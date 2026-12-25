import { CodexRetries, retryTiming, type RetryTiming } from "./retry";
import { AutoReviews } from "./reviews";
import { trackExec } from "./orphans";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLineParser, readLine } from "../wire";
import { mcpGateway } from "../mcp/gateway";
import { codexBinary, codexEnv } from "../distribution/runtime";
import { codexSsh } from "../ssh";

export type Channel = {
  retries: CodexRetries;
  reviews: AutoReviews;
  registerSession?: (id: string) => void;
  ssh: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout"> & { openingThread?: () => void; drainWhenIdle?: import("../channel").DrainWhenIdle };
  url: string; token: string; publish: (servers: Record<string, any>, scope: AbortSignal) => object;
};

export async function connect(host: string, signal: AbortSignal, fail: (e: Error) => void, present: () => boolean,
  onReconnecting?: (pending: boolean) => void): Promise<Channel> {
  signal.throwIfAborted();
  const reviews = new AutoReviews();
  const retries = new CodexRetries();
  const onRetry = (hint: RetryTiming) => {
    retries.timing(hint);
    if (hint.overloaded) reviews.overloaded(hint.retryAt);
  };
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-exec-"));
  const token = randomBytes(32).toString("hex");
  const file = join(dir, "token");
  const children = new Set<ChildProcessWithoutNullStreams>();
  signal.addEventListener("abort", () => {
    for (const child of children) {
      child.stdin.end();
      child.kill();
      setTimeout(() => { if (children.has(child)) child.kill("SIGKILL"); }, 2000).unref();
    }
    rmSync(dir, { recursive: true, force: true });
  }, { once: true });

  function launch(label: string, argv: string[], diagnostic?: (line: string) => void) {
    signal.throwIfAborted();
    const child = spawn(argv[0]!, argv.slice(1), { stdio: "pipe", env: label === "exec-server" ? codexEnv() : process.env });
    children.add(child);
    if (diagnostic) {
      const lines = createLineParser(diagnostic, fail);
      child.stderr.on("data", lines.push).on("end", lines.flush);
    } else child.stderr.pipe(process.stderr, { end: false });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", (code, sig) => {
      children.delete(child);
      if (!signal.aborted) fail(new Error(`${label} exited (${sig ?? code})`));
    });
    return child;
  }

  writeFileSync(file, token, { mode: 0o600 });
  const worker = launch("exec-server", [
    codexBinary(), "exec-server",
    "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token", "--ws-token-file", file,
  ]);
  trackExec(dir, worker.pid);
  const port = await new Promise<number>((resolve, reject) => {
    readLine(worker.stdout, (line) => {
      const match = line?.match(/^ws:\/\/127\.0\.0\.1:(\d+)\/?$/);
      if (!match) return reject(new Error("no loopback address from exec-server"));
      resolve(Number(match[1]));
    });
  });
  worker.stdout.resume();
  const mcp = mcpGateway(signal, present);
  if (process.env.CLI_REMOTE_DAEMON !== "off") {
    const { connectRelay } = await import("../relay");
    const ssh = await connectRelay(codexSsh(host), { exec: port, mcp: mcp.port, onRetry, onReconnecting }, signal, fail);
    return {
      reviews, retries, ssh, registerSession: ssh.registerSession, url: `ws://127.0.0.1:${ssh.ports.exec}`, token,
      publish: (servers, scope) => mcp.publish(servers, ssh.ports.mcp, scope),
    };
  }
  // Let sshd allocate the port atomically. Only accept OpenSSH's confirmation
  // for this worker; a channel with no confirmation must time out.
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("SSH tunnel closed")), { once: true });
    const ports = new Map<number, number>();
    const ssh = launch("ssh/app-server", codexSsh(host, [port, mcp.port]), line => {
      const match = line.match(/^Allocated port (\d+) for remote forward to 127\.0\.0\.1:(\d+)$/);
      if (match) {
        ports.set(Number(match[2]), Number(match[1]));
        if (ports.has(port) && ports.has(mcp.port)) resolve({
          reviews, retries, ssh, url: `ws://127.0.0.1:${ports.get(port)}`, token,
          publish: (servers, scope) => mcp.publish(servers, ports.get(mcp.port)!, scope),
        });
      } else if (line.includes("codex_core::responses_retry")) {
        const hint = retryTiming(line);
        if (hint) onRetry(hint);
      } else process.stderr.write(line + "\n");
    });
  });
}
