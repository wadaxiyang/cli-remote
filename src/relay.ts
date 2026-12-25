import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { channel, type DrainWhenIdle, type Reattachment } from "./channel";
import { retryTiming, type RetryTiming } from "./codex/retry";
import { remainingGroup, sameGroup } from "./process-group";
import { createLineParser } from "./wire";

const reviewSecret = (key: Buffer) => createHmac("sha256", key).update("dsh-review/v1").digest("hex");

type Service = "exec" | "mcp";
type Ports = { exec?: number; mcp: number };
type Packet =
  | { type: "ready"; ports: Ports; cwd?: string; version?: string; autoReview?: boolean }
  | { type: "unavailable"; reason: "missing" | "profile" }
  | { type: "retry"; timing: RetryTiming }
  | { type: "open"; id: number; service: Service }
  | { type: "data"; id: number; data: string }
  | { type: "close"; id: number };

// The daemon can spool traffic during a disconnect. Seal it before the
// sequence queue so SQLite never receives plaintext RPC, WS headers or tokens.
// The per-instance key travels only in the initial spawn over SSH.
function sendPacket(output: Writable, key: Buffer, role: "center" | "worker", packet: Packet) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(role));
  const data = cipher.update(JSON.stringify(packet));
  return output.write(Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64") + "\n");
}

export function link(input: Readable, output: Writable, key: Buffer, role: "center" | "worker",
  rpc: Writable, signal: AbortSignal, control: (packet: Extract<Packet, { type: "ready" | "open" | "unavailable" | "retry" }>) => void,
  fail: (error: Error) => void) {
  const sockets = new Map<number, Socket>();
  const closing = new Set<Socket>();
  const blocked = new Map<Writable, () => void>();
  const incoming = Buffer.from(role === "center" ? "worker" : "center");

  function send(packet: Packet) {
    if (signal.aborted) return;
    return sendPacket(output, key, role, packet);
  }
  // RPC, exec and MCP share one output. One drain wakes all sources that
  // this link paused, even when many sockets fill the pipe together.
  const paused = new Set<Readable>();
  function resumeSources() {
    const sources = [...paused];
    paused.clear();
    for (const stream of sources) if (!signal.aborted && !stream.destroyed) stream.resume();
  }
  function forward(id: number, stream: Readable) {
    stream.once("close", () => {
      if (paused.delete(stream) && !paused.size) output.off("drain", resumeSources);
    });
    stream.on("data", (data: Buffer) => {
      for (let i = 0; i < data.length; i += 65536) {
        if (send({ type: "data", id, data: data.subarray(i, i + 65536).toString("base64") }) === false && !stream.isPaused()) {
          stream.pause();
          if (!paused.size) output.once("drain", resumeSources);
          paused.add(stream);
        }
      }
    });
  }
  function bind(id: number, socket: Socket) {
    sockets.set(id, socket);
    forward(id, socket);
    socket.on("error", () => socket.destroy()).once("close", () => {
      closing.delete(socket);
      if (sockets.delete(id)) send({ type: "close", id });
    });
  }
  const parser = createLineParser(line => {
    if (signal.aborted) return;
    try {
      const frame = Buffer.from(line, "base64");
      const cipher = createDecipheriv("aes-256-gcm", key, frame.subarray(0, 12))
        .setAAD(incoming).setAuthTag(frame.subarray(-16));
      const msg: Packet = JSON.parse(Buffer.concat([cipher.update(frame.subarray(12, -16)), cipher.final()]).toString());
      if (msg.type === "data") {
        const dest = msg.id === 0 ? rpc : sockets.get(msg.id);
        if (dest && !dest.write(Buffer.from(msg.data, "base64")) && !blocked.has(dest)) {
          input.pause();
          const resume = () => {
            dest.off("drain", resume).off("close", resume);
            blocked.delete(dest);
            if (!blocked.size && !signal.aborted) input.resume();
          };
          blocked.set(dest, resume);
          dest.once("drain", resume).once("close", resume);
        }
      } else if (msg.type === "close") {
        const socket = sockets.get(msg.id);
        if (socket) {
          // The remote socket is already closed. Flush queued bytes, then
          // release both halves even if the local service never sends FIN.
          sockets.delete(msg.id);
          closing.add(socket);
          socket.end(() => socket.destroy());
        }
      } else control(msg);
    } catch { fail(new Error("invalid relay packet")); }
  }, fail, 256 * 1024);
  input.on("data", parser.push).on("error", fail);
  output.on("error", fail);
  signal.addEventListener("abort", () => {
    parser.stop();
    output.off("drain", resumeSources);
    paused.clear();
    for (const release of blocked.values()) release();
    for (const socket of sockets.values()) socket.destroy();
    for (const socket of closing) socket.destroy();
    closing.clear();
    sockets.clear();
  }, { once: true });
  return { send, bind, forward };
}

// The vendor process and loopback listeners belong to the daemon instance.
// Grok and DSH need only worker MCP. Codex also opens an execution channel.
export async function serveRelay(backend: "grok" | "dsh" | "codex") {
  const key = Buffer.from(process.env.CLI_REMOTE_RELAY_KEY ?? "", "hex");
  delete process.env.CLI_REMOTE_RELAY_KEY;
  if (key.length !== 32) throw new Error("missing relay key");
  const controller = new AbortController();
  const dsh = backend === "dsh" ? await (await import("./dsh/profile")).prepare() : undefined;
  if (dsh?.reason) {
    sendPacket(process.stdout, key, "center", { type: "unavailable", reason: dsh.reason });
    return;
  }
  // DSH's companion uses the existing authenticated MCP tunnel.
  let index = 0, connected = false;
  const reviewPort = dsh?.autoReview ? await listen("mcp") : undefined;
  // Older workers do not accept timing packets on the encrypted relay.
  const timing = backend === "codex" && process.env.CLI_REMOTE_RETRY_TIMING === "1";
  delete process.env.CLI_REMOTE_RETRY_TIMING;
  const app = backend !== "codex" ? spawn(dsh?.bin ?? backend, dsh?.args ?? ["agent", "--no-leader", "stdio"], {
    ...(reviewPort && { env: { ...process.env, CLI_REMOTE_REVIEW_PORT: String(reviewPort), CLI_REMOTE_REVIEW_SECRET: reviewSecret(key) } }),
    detached: process.platform === "linux", stdio: ["pipe", "pipe", "ignore"],
  }) : spawn("codex", ["app-server", "--stdio"], {
    env: { ...process.env, CODEX_EXEC_SERVER_URL: "none",
      ...(timing && { RUST_LOG: (process.env.RUST_LOG || "error") + ",codex_core::responses_retry=warn" }) },
    detached: process.platform === "linux", stdio: "pipe",
  });
  let helpers: Map<number, string> | undefined;
  const running = () => !!app.pid && app.exitCode === null && app.signalCode === null;
  function stop() {
    if (controller.signal.aborted) return;
    controller.abort();
    process.stdin.pause();
    app.stdin.end();
    if (running()) app.kill();
  }
  app.once("exit", () => {
    if (app.pid) helpers = remainingGroup(app.pid);
    if (helpers) stop(); // A surviving helper may hold the stdio pipes open.
  });

  async function reap() {
    // The daemon CLI calls process.exit as soon as serveRelay returns.
    // An unref'ed escalation timer alone cannot enforce this deadline.
    const deadline = performance.now() + 1500;
    while (running() && performance.now() < deadline) await Bun.sleep(15);
    if (running()) app.kill("SIGKILL");
    while (running() && performance.now() < deadline + 500) await Bun.sleep(15);
    const group = app.pid;
    if (!group || !helpers || !sameGroup(group, helpers)) return;
    try { process.kill(-group, "SIGTERM"); } catch {}
    while (sameGroup(group, helpers) && performance.now() < deadline) await Bun.sleep(15);
    if (sameGroup(group, helpers)) try { process.kill(-group, "SIGKILL"); } catch {}
    while (sameGroup(group, helpers) && performance.now() < deadline + 500) await Bun.sleep(15);
  }
  process.once("SIGTERM", stop).once("SIGINT", stop);
  process.stdin.once("end", stop);
  app.once("error", stop).once("close", stop);
  app.stdin.on("error", stop);
  const mux = link(process.stdin, process.stdout, key, "center", app.stdin, controller.signal, stop, stop);
  if (app.stderr && !timing) app.stderr.pipe(process.stderr, { end: false });
  if (timing && app.stderr) {
    const lines = createLineParser(line => {
      if (!line.includes("codex_core::responses_retry")) return void process.stderr.write(line + "\n");
      const hint = retryTiming(line);
      if (hint) mux.send({ type: "retry", timing: hint });
    }, undefined, 256 * 1024);
    app.stderr.on("data", lines.push).on("end", lines.flush);
  }
  if (backend === "grok") {
    const { guardedOutput } = await import("./grok/policy");
    mux.forward(0, guardedOutput(app, stop));
  } else mux.forward(0, app.stdout);
  function listen(service: Service) {
    return new Promise<number>((resolve, reject) => {
      const server = createServer(socket => {
        if (!connected) return socket.destroy();
        const id = ++index;
        mux.send({ type: "open", id, service });
        mux.bind(id, socket);
      });
      server.maxConnections = 128;
      controller.signal.addEventListener("abort", () => server.close(), { once: true });
      server.once("error", reject).listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address !== "string") resolve(address.port);
      });
    });
  }
  try {
    const [exec, mcp] = await Promise.all([backend !== "codex" ? undefined : listen("exec"), reviewPort ?? listen("mcp")]);
    connected = true;
    mux.send({ type: "ready", ports: { exec, mcp }, cwd: backend !== "codex" ? process.cwd() : undefined, version: dsh?.version, autoReview: backend === "grok" || dsh?.autoReview });
    await new Promise<void>(resolve => {
      if (controller.signal.aborted) resolve();
      else controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally { stop(); await reap(); }
}

export function connectRelay(ssh: string[],
  local: Ports & { onRetry?: (hint: RetryTiming) => void; onReconnecting?: (pending: boolean) => void },
  signal: AbortSignal, fail: (e: Error) => void,
  acp?: { backend: "grok" | "dsh"; cwd: string; secondary?: boolean; reattachment: Reattachment }) {
  const key = randomBytes(32);
  const remote = channel({
    ssh, workerHost: ssh.at(-1), secondary: acp?.secondary, signal, steal: false,
    reattachment: acp?.reattachment, onReconnecting: local.onReconnecting,
    spawn: { argv: ["cli-remoted", (acp?.backend ?? "codex") + "-relay"], cwd: acp?.cwd ?? ".", env: { CLI_REMOTE_RELAY_KEY: key.toString("hex"), ...(local.onRetry && { CLI_REMOTE_RETRY_TIMING: "1" }) } },
  });
  const stdin = new PassThrough(), stdout = new PassThrough();
  return new Promise<{
    stdin: Writable; stdout: Readable; drainWhenIdle: DrainWhenIdle; canDrain: () => boolean;
    registerSession: (id: string) => void; openingThread: () => void;
    ports: Ports; cwd?: string; version?: string; autoReview?: boolean; reviewSecret: string;
  }>((resolve, reject) => {
    function stop(error: Error) {
      reject(error);
      if (!signal.aborted) fail(error);
    }
    remote.on("error", stop);
    remote.on("exit", () => stop(new Error(acp ? acp.backend + " relay exited. Check the center cli-remoted version and login." : "Codex daemon instance exited")));
    const mux = link(remote.stdout!, remote.stdin!, key, "worker", stdout, signal, msg => {
      if (msg.type === "retry") return local.onRetry?.(msg.timing);
      if (msg.type === "unavailable") return stop(new Error(msg.reason === "missing"
        ? "DSH not installed on the center" : "DSH profile check failed. Verify the center DSH version and ACP profile."));
      if (msg.type === "ready") {
        if (!msg.ports?.mcp || (local.exec && !msg.ports.exec)) return stop(new Error("missing relay port"));
        resolve({
          stdin, stdout, drainWhenIdle: remote.drainWhenIdle, canDrain: remote.canDrain,
          registerSession: remote.registerSession, openingThread: remote.openingThread,
          reviewSecret: reviewSecret(key), ports: msg.ports, cwd: msg.cwd, version: msg.version, autoReview: msg.autoReview,
        });
      }
      else if (msg.type === "open" && ((msg.service === "exec" && local.exec) || msg.service === "mcp")) {
        mux.bind(msg.id, createConnection(local[msg.service]!, "127.0.0.1"));
      } else stop(new Error("unexpected relay message"));
    }, stop);
    mux.forward(0, stdin);
  });
}
