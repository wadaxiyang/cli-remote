import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { owner, recoveryRequest } from "./codex/recovery";
import { reapHelpers, remainingGroup } from "./process-group";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import pkg from "../package.json";
import { activeRuntimeIdentity, initializeRuntime, prepareIsolated, runtimeIdentity, scopeDir, startupFailure } from "./claude/runtime";
import { runNightly } from "./claude/nightly";
import { lockedLaunch, sessionArgs } from "./claude/writer";
import { agentEnv, agentTarget } from "./managed/paths";
import { versionService } from "./compatibility";
import { backends } from "./backends";
import { logEvent } from "./logs";
import { registerWorker } from "./registry";
import { historyEnabled, registerHistory, type HistoryTarget } from "./history-registration";
import { home, nodeId, selfCmd } from "./platform";
import {
  ATTACHED, CLAUDE_ATTACHED, CATALOG_MAX_BYTES, createLineParser, DEFAULT_SPOOL_BYTES, encodeMsg, HANDSHAKE_MAX_BYTES, PROTOCOL, readLine, spoolBytes,
  type ClientMsg, type Control, type InstanceInfo, type ServerMsg, type SpawnSpec,
} from "./wire";

const STDERR_TAIL_BYTES = 8 * 1024;
const FIRST_FRAME_MS = 5000;
const CHILD_GRACE_MS = 3000;
export const SHUTDOWN_MS = CHILD_GRACE_MS + 500;
const envNum = (name: string, fallback: number) => {
  const n = Number(Bun.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
export const daemonDir = () => join(home, ".cli-remote");

const dial = (path: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect({ path, allowHalfOpen: true });
  s.once("connect", () => resolve(s.removeAllListeners("error")));
  s.once("error", (err) => { s.destroy(); reject(err); });
});

async function poll<T>(fn: () => Promise<T>, timeoutMs: number, msg: string): Promise<T> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(50)) {
    try { return await fn(); } catch {}
  }
  throw new Error(msg);
}

/** Sends one control request to the local daemon and returns the parsed JSON response. */
export async function ask<T = any>(req: Control, dir = daemonDir(), timeoutMs = 2000): Promise<T> {
  const s = await dial(join(dir, "daemon.sock"));
  return new Promise((resolve, reject) => {
    const finish = (err?: Error, val?: T) => {
      clearTimeout(timer);
      detach();
      s.destroy();
      err ? reject(err) : resolve(val as T);
    };
    const timer = setTimeout(() => finish(new Error("daemon control timeout")), timeoutMs);
    const detach = readLine(s, (line, _rest, err) => {
      if (err || line === null) return finish(err ?? new Error("daemon closed connection"));
      try { finish(undefined, JSON.parse(line) as T); } catch (e) { finish(e as Error); }
    }, "catalog" in req ? CATALOG_MAX_BYTES : HANDSHAKE_MAX_BYTES);
    s.on("error", finish).end(`${JSON.stringify(req)}\n`);
  });
}

// Hold an idle window until the updater disconnects. A failed or interrupted
// updater cannot leave the daemon permanently locked.
export async function reserveLauncherChange(dir = daemonDir()) {
  const deadline = Date.now() + 6000;
  for (;;) {
    const socket = await dial(join(dir, "daemon.sock")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw error;
    });
    if (!socket) return;
    const state = await new Promise<string | null>(resolve => {
      socket.setTimeout(3000, () => socket.destroy());
      readLine(socket, line => resolve(line));
      socket.write('{"launcherChange":true}\n');
    });
    if (state === "ready") {
      socket.setTimeout(0);
      socket.on("error", () => socket.destroy());
      return socket;
    }
    socket.destroy();
    if (state !== "draining" || Date.now() >= deadline)
      throw Error("Cannot reserve an idle daemon for the Claude launcher. Retry update when idle");
    await Bun.sleep(200);
  }
}

// A long-lived service must not lend the installing login's terminal,
// connection metadata or forwarded agent to unrelated future sessions.
export function serviceEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  for (const name of ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "SSH_ORIGINAL_COMMAND", "SSH_USER_AUTH",
    "SSH_AUTH_SOCK", "SSH_AGENT_PID"]) delete env[name];
  return env;
}

/** Spawns a detached daemon process with stdout/stderr redirected to daemon.log. */
export function startDaemon(dir = daemonDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFd = openSync(join(dir, "daemon.log"), "a", 0o600);
  const [cmd, ...args] = selfCmd();
  spawn(cmd!, [...args, "daemon", "serve"], { detached: true, env: serviceEnv(), stdio: ["ignore", logFd, logFd] }).unref();
  closeSync(logFd);
}

/** Waits for the daemon socket to answer `{ version: true }`. */
export const waitDaemon = (dir = daemonDir(), timeoutMs = 5000): Promise<unknown> =>
  poll(() => ask({ version: true }, dir, 300), timeoutMs, "daemon did not become ready");

function stateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("invalid daemon state file");
  return path;
}

async function bindSocket(server: Server, sockPath: string, dir: string): Promise<Database | undefined> {
  // Serialize stale socket removal. Two starters must not both unlink a
  // path observed before the other one bound it. Never open the replay DB
  // until we own the endpoint. Keep the reservation until the DB is closed,
  // even if a cleanup tool removes the live socket path.
  let bound = false;
  const lock = new Database(stateFile(join(dir, ".daemon-start.lock")));
  try {
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch (e) {
      if ((e as { code?: string }).code === "SQLITE_BUSY") return;
      throw e;
    }
    const old = lstatSync(sockPath, { bigint: true, throwIfNoEntry: false });
    if (old) {
      if (!old.isSocket()) throw new Error("invalid daemon socket path");
      // A busy, starting or suspended daemon can take arbitrarily long to
      // answer a version query. A successful connect already proves ownership.
      try {
        const existing = await dial(sockPath);
        existing.destroy();
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ECONNREFUSED" && code !== "ENOENT") throw e;
      }
      const current = lstatSync(sockPath, { bigint: true, throwIfNoEntry: false });
      if (current) {
        if (!current.isSocket() || current.dev !== old.dev || current.ino !== old.ino) return;
        unlinkSync(sockPath);
      }
    }
    try {
      await new Promise<void>((res, rej) => server.once("listening", res).once("error", rej).listen(sockPath));
      bound = true;
      return lock;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") return;
      throw e;
    } finally { server.removeAllListeners("listening").removeAllListeners("error"); }
  } finally { if (!bound) lock.close(); }
}

const send = (s: Socket | undefined, data: string | ServerMsg): boolean => {
  if (!data || !s || s.destroyed || !s.writable) return false;
  s.write(typeof data === "string" ? data : encodeMsg(data));
  return true;
};

type Instance = {
  history?: HistoryTarget;
  attachKey?: string; centerId?: string; boundWorkerId?: string; isolated: boolean;
  codex?: {
    epoch: number;
    owners: Set<string>; shared: boolean; lastActivity?: InstanceInfo["activity"];
    disconnectId?: string;
  };
  inputBlocked?: boolean; flushInput?: () => void;
  drain?: boolean; replaying?: boolean; activity?: InstanceInfo["activity"]; detachedAt?: number;
  id: string; workerId?: string; cwd: string; child: ChildProcess; started: number;
  reaped: Promise<void>; stopDeadline?: number;
  outSeq: number; baseSeq: number; inSeq: number; bytes: number; resetSpool?: boolean;
  state: "running" | "detached" | "exited";
  exitCode: number | null; signalCode: NodeJS.Signals | null; exitDelivered: boolean;
  stderrPending: string; client?: Socket; drop?: (end?: boolean) => void; linger?: ReturnType<typeof setTimeout>;
};

/** Runs the long-lived daemon process listening on `~/.cli-remote/daemon.sock`. */
export async function serve(dir = daemonDir(), probeMs = 30_000): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sockPath = join(dir, "daemon.sock"), pidPath = join(dir, "daemon.pid");
  const cap = spoolBytes();
  const limit = Math.max(cap, DEFAULT_SPOOL_BYTES);
  const lingerMs = envNum("CLI_REMOTE_LINGER_MS", 30 * 60 * 1000);
  // Incoming connections can arrive while the runtime and spool initialize.
  // Leave them unread until the parser and all dependencies are ready.
  const ready = Promise.withResolvers<void>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => {});
    void ready.promise.then(() => { if (!socket.destroyed) accept(socket); });
  });
  stateFile(pidPath);
  const database = stateFile(join(dir, "daemon.db"));
  for (const suffix of ["-journal", "-wal", "-shm"]) stateFile(database + suffix);
  const ownership = await bindSocket(server, sockPath, dir);
  if (!ownership) return;
  chmodSync(sockPath, 0o600);
  const endpoint = lstatSync(sockPath, { bigint: true });
  writeFileSync(stateFile(pidPath), String(process.pid));
  logEvent("daemon", "started");

  const { openSpool } = await import("./spool");
  const spool = openSpool(database), instances = new Map<string, Instance>();
  const { buildId, syncStartupLauncher } = await import("./distribution/release");
  const ccRuntime = await initializeRuntime(syncStartupLauncher);
  const info = { version: pkg.version, protocol: PROTOCOL, pid: process.pid, buildId };
  const version = versionService(serviceEnv());
  const usage = (await import("./usage/center")).usageService(dir);
  const catalog = (await import("./catalog/catalog")).catalogService(dir);
  let nightly: AbortController | undefined;
  let queries = 0;
  let closing = 0;
  let stopping = false;
  let reloadPending = false, changingLauncher = false;
  const reloadWhenIdle = () => {
    if (!reloadPending || stopping || changingLauncher || instances.size || queries || closing) return;
    // exec preserves the systemd service PID. Re-enter the original wrapper
    // so rollback also works when the current executable came from the cache.
    const wrapper = join(home, ".local/bin/cli-remoted");
    try {
      process.execve!(wrapper, [wrapper, "serve"], serviceEnv() as Record<string, string>);
    } catch (e) {
      reloadPending = false;
      console.error("cli-remoted: reload failed", (e as Error).message);
    }
  };

  const setLinger = (inst: Instance, fn: () => void) => {
    clearTimeout(inst.linger);
    inst.linger = stopping ? undefined : setTimeout(fn, lingerMs);
  };
  const detachInst = (inst: Instance) => {
    inst.state = "detached";
    if (inst.codex) {
      inst.codex.disconnectId = randomUUID();
      inst.codex.lastActivity = inst.activity;
      inst.activity = undefined;
    }
    inst.detachedAt = Date.now();
    logEvent("channel", "detached");
    setLinger(inst, () => stopInstance(inst));
  };
  // A short-lived SQLite writer can prevent a DELETE. Retain only IDs,
  // never children, sockets or replay data. No polling in the normal case.
  const pendingDrops = new Set<string>();
  let cleanup: ReturnType<typeof setTimeout> | undefined;
  const discard = (id: string) => {
    try {
      spool.drop(id);
      pendingDrops.delete(id);
      return true;
    } catch {
      if (!pendingDrops.size) console.error("cli-remoted: replay cleanup delayed");
      pendingDrops.add(id);
      if (!stopping && !cleanup) cleanup = setTimeout(() => {
        cleanup = undefined;
        for (const id of pendingDrops) if (!discard(id)) break;
      }, 500).unref();
      return false;
    }
  };
  const forget = (inst: Instance) => {
    clearTimeout(inst.linger);
    if (instances.get(inst.id) !== inst) return;
    instances.delete(inst.id);
    logEvent("channel", "closed");
    if (inst.bytes || inst.resetSpool) discard(inst.id);
    if (reloadPending) setImmediate(reloadWhenIdle);
  };
  const flushStderr = (inst: Instance, socket = inst.client) => {
    if (inst.stderrPending && send(socket, { type: "stderr", text: inst.stderrPending })) inst.stderrPending = "";
  };
  const deliverExit = (inst: Instance, socket = inst.client) => {
    flushStderr(inst, socket);
    if (send(socket, { type: "exit", out: inst.outSeq, code: inst.exitCode, signal: inst.signalCode })) inst.exitDelivered = true;
  };
  const exited = (inst: Instance, code: number | null, signal: NodeJS.Signals | null) => {
    if (inst.state === "exited") return;
    inst.state = "exited";
    inst.exitCode = code;
    inst.signalCode = signal;
    if (inst.replaying) return;
    deliverExit(inst);
    inst.drop?.();
    inst.exitDelivered ? forget(inst) : setLinger(inst, () => forget(inst));
  };
  const stopInstance = (inst: Instance) => {
    inst.drop?.();
    if (inst.state !== "exited") {
      inst.state = "exited";
      // close can follow exit much later when a helper inherits the pipes.
      // Neither reload nor an explicit release may race group cleanup.
      closing++;
      inst.stopDeadline = performance.now() + CHILD_GRACE_MS;
      const signal = (sig: NodeJS.Signals) => {
        if (inst.child.exitCode !== null || inst.child.signalCode !== null) return;
        try {
          if ((process.platform === "linux" || inst.isolated) && inst.child.pid) process.kill(-inst.child.pid, sig);
          else inst.child.kill(sig);
        } catch {}
      };
      signal("SIGTERM");
      const deadline = setTimeout(() => {
        signal("SIGKILL");
        // An independently detached command may still hold a pipe. Close
        // only our cancelled endpoints, never signal an unverified group.
        inst.child.stdin?.destroy();
        inst.child.stdout?.destroy();
        inst.child.stderr?.destroy();
      }, CHILD_GRACE_MS).unref();
      void inst.reaped.then(() => {
        clearTimeout(deadline);
        closing--;
        if (stopping && !closing) process.exit(0);
        setImmediate(reloadWhenIdle);
      });
    }
    forget(inst);
  };
  const start = (id: string, spec: SpawnSpec, attachKey?: string): Instance | { error: string } => {
    if (!Array.isArray(spec?.argv) || typeof spec.argv[0] !== "string" || typeof spec.cwd !== "string") return { error: "invalid spawn spec" };
    const cwd = isAbsolute(spec.cwd) ? spec.cwd : join(home, spec.cwd);
    const backend = spec.argv[0] === "claude" ? "cc" : spec.argv[0] === "cli-remoted"
      ? backends.find(name => spec.argv[1] === name + "-relay") : undefined;
    let child: ChildProcess, writer: string | undefined;
    try {
      const args = spec.argv.slice(1);
      const base = serviceEnv(spec.env);
      let command = spec.argv[0], env: NodeJS.ProcessEnv;
      if (backend === "cc") {
        const target = agentTarget("cc", base);
        const runtime = target.runtime;
        if (!!runtime !== !!spec.claude || runtime?.id !== ccRuntime || runtime?.id !== spec.claude?.runtime) throw new Error("Claude runtime changed");
        if (runtime) {
          if (!spec.claude || spec.cwd !== scopeDir(spec.claude, nodeId()) || !attachKey) throw new Error("Claude runtime binding required");
          mkdirSync(cwd, { recursive: true, mode: 0o700 });
          if (realpathSync(cwd) !== cwd) throw new Error("invalid Claude workspace");
          command = runtime.binary;
          env = prepareIsolated(runtime, spec.claude, args);
          for (const key of ["CLAUDE_CODE_DISABLE_CLAUDE_MDS", "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"]) {
            if (spec.env[key] === "1") env[key] = "1";
          }
        } else env = target.env;
      } else {
        if (spec.claude) throw new Error("invalid Claude binding");
        env = backend ? agentEnv(backend, base) : { ...base, PATH: join(home, ".local/bin") + ":" + base.PATH };
      }
      if (!spec.claude) mkdirSync(cwd, { recursive: true });
      writer = backend === "cc" ? sessionArgs(args).writer : undefined;
      const launch = backend === "cc" && process.platform === "linux"
        ? { command: process.execPath, args: [...selfCmd().slice(1), "--cc-daemon-child", String(process.pid), home, command, ...args] }
        : writer ? lockedLaunch(home, writer, command, args) : { command, args };
      child = spawn(launch.command, launch.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform === "linux" || !!spec.claude });
    } catch (err) { return { error: err instanceof Error ? err.message : String(err) }; }

    const reaped = Promise.withResolvers<void>();
    const inst: Instance = {
      reaped: reaped.promise,
      history: backend && (backend !== "cc" || (spec.claude && writer))
        ? { backend, cwd, claude: spec.claude, writer } : undefined,
      id, cwd, child, attachKey, isolated: !!spec.claude, started: Date.now(), outSeq: 0, baseSeq: 0, inSeq: 0, bytes: 0,
      state: "detached", exitCode: null, signalCode: null, exitDelivered: false, stderrPending: "",
    };
    instances.set(id, inst);
    const pending: string[] = [];
    const flushOut = () => {
      if (!pending.length) return;
      // A stopped child can flush its pipes after forget(), even after a new
      // instance has reused the ID. Never recreate or contaminate its spool.
      if (instances.get(id) !== inst) { pending.length = 0; return; }
      const batch = pending.splice(0), firstSeq = inst.outSeq + 1;
      inst.outSeq += batch.length;
      try {
        // A write gap invalidates the whole prefix. Drop it before counting
        // a fresh suffix, even if several successive writes failed.
        if (inst.resetSpool) {
          spool.drop(inst.id);
          inst.resetSpool = false;
        }
        inst.bytes += spool.appendBatch(inst.id, firstSeq, batch);
        if (inst.bytes > cap) {
          const t = spool.trim(inst.id, Math.max(1, Math.floor(cap / 2)), cap);
          inst.baseSeq = Math.max(inst.baseSeq, t.baseSeq);
          inst.bytes = t.bytes;
        }
      } catch {
        if (!inst.resetSpool) console.error("cli-remoted: spool write failed, affected output cannot be replayed");
        if (inst.bytes) inst.resetSpool = true;
        inst.baseSeq = inst.outSeq;
        inst.bytes = 0;
      }
      const client = inst.client;
      if (client && !inst.replaying) {
        send(client, batch.map((line, i) => encodeMsg({ type: "out", seq: firstSeq + i, line, bytes: inst.bytes })).join(""));
        if (client.writableNeedDrain && !child.stdout!.isPaused()) {
          child.stdout!.pause();
          client.once("drain", () => { if (inst.client === client) child.stdout!.resume(); });
        }
      }
    };
    // A stalled writer may never finish its line. Bound that prefix before
    // it enters SQLite and fail this instance without forwarding a fragment.
    const stdoutParser = createLineParser(line => pending.push(line), () => {
      if (instances.get(id) !== inst) return;
      flushOut();
      send(inst.client, { type: "error", code: "refused", message: "daemon output line too long" });
      stopInstance(inst);
    }, limit);
    const pushStderr = (text: string) => {
      if (!text) return;
      if (!send(inst.client, { type: "stderr", text })) inst.stderrPending = (inst.stderrPending + text).slice(-STDERR_TAIL_BYTES);
    };
    // The pipe survives attachments. Keep one listener, never a callback
    // for each stale socket, and only flush the current transport's queue.
    const writable = () => {
      inst.inputBlocked = false;
      inst.flushInput?.();
    };
    child.stdin!.on("error", () => {}).on("drain", writable).on("close", writable);
    child.stdout!
      .on("data", (c: Buffer) => { stdoutParser.push(c); flushOut(); })
      .on("end", () => { stdoutParser.flush(); flushOut(); });
    child.stderr!.setEncoding("utf8").on("data", pushStderr);
    let helpers: Promise<void> | undefined;
    child.once("exit", () => {
      if (!child.pid || process.platform !== "linux") return;
      const members = remainingGroup(child.pid);
      if (members) helpers = reapHelpers(child.pid, members, inst.stopDeadline ?? performance.now() + CHILD_GRACE_MS);
    });
    child.on("error", (err) => {
      console.error(`cli-remoted: spawn error for ${id}:`, err.message);
      pushStderr(`spawn failed: ${err.message}\n`);
      exited(inst, (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1, null);
    }).once("close", async (code, signal) => {
      if (helpers) await helpers;
      reaped.resolve();
      exited(inst, code, signal);
    });
    return inst;
  };
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    logEvent("daemon", "stopped");
    nightly?.abort("stopped");
    usage.stop();
    catalog.stop();
    for (const inst of [...instances.values()]) stopInstance(inst);
    clearTimeout(cleanup);
    try { spool.close(); } catch {}
    try {
      if (readFileSync(stateFile(pidPath), "utf8").trim() === String(process.pid)) unlinkSync(pidPath);
    } catch {}
    try {
      const current = lstatSync(sockPath, { bigint: true, throwIfNoEntry: false });
      if (current?.isSocket() && current.dev === endpoint.dev && current.ino === endpoint.ino) {
        server.close();
        unlinkSync(sockPath);
      } else server.unref();
    } catch {}
    ownership.close();
    if (!closing) process.exit(0);
    // Let outstanding SIGKILL deadlines fire and reap the children. Inherited
    // pipe descriptors in a grandchild must not prevent shutdown forever.
    setTimeout(() => process.exit(0), SHUTDOWN_MS);
  };

  function accept(socket: Socket) {
    // This is the local Unix socket. Neither connecting to SSH nor waiting
    // for daemon startup consumes the deadline for the first complete line.
    const firstFrame = setTimeout(() => socket.destroy(), FIRST_FRAME_MS).unref();
    socket.once("close", () => clearTimeout(firstFrame));
    // allowHalfOpen preserves asynchronous replies after a client's EOF.
    // Once our own output has flushed, do not wait for another peer FIN.
    socket.once("finish", () => socket.destroy());
    let attached: Instance | undefined;
    let probeTimer: ReturnType<typeof setInterval> | undefined;
    let probe = 0, answered = 0;
    let historyCenter: string | undefined;
    let querying = false;
    const endJson = (obj: object, cb?: () => void) => { parser.stop(); socket.end(`${JSON.stringify(obj)}\n`, cb); };
    const fail = (code: "gone" | "busy" | "refused", message: string) => endJson({ type: "error", code, message });

    // Keep probes, close and cancellation controls readable while a child
    // stops consuming stdin. Pending inputs belong to this attachment only.
    // A replacement will send them again from its last acknowledged cursor.
    const pending = new Map<number, string>();
    let pendingBytes = 0;
    const cost = (line: string) => Math.max(64, Buffer.byteLength(line) + 1);
    const writeInput = (inst: Instance, seq: number, line: string) => {
      const stdin = inst.child.stdin;
      if (!stdin?.writable) return fail("gone", "child input closed");
      inst.inputBlocked = !stdin.write(line + "\n");
      inst.inSeq = seq;
      send(socket, { type: "ack_in", seq });
    };
    const flushInput = () => {
      if (!attached || attached.client !== socket || attached.replaying) return;
      for (const [seq, line] of pending) {
        if (attached.inputBlocked || !socket.writable) return;
        pending.delete(seq);
        pendingBytes -= cost(line);
        writeInput(attached, seq, line);
      }
    };

    const onLine = (raw: string) => {
      if (!attached) clearTimeout(firstFrame);
      if (stopping) return fail("refused", "daemon stopping");
      if (attached && (attached.client !== socket || !raw)) return;
      let req: Record<string, any>;
      try { req = JSON.parse(raw); } catch { return fail("refused", "invalid json"); }
      if (!req || typeof req !== "object" || Array.isArray(req)) return fail("refused", "invalid frame");
      if (attached) {
        const msg = req as ClientMsg;
        if (msg.type === "codexOwner" && attached.codex) {
          const c = attached.codex;
          const ref = owner.safeParse(msg.owner).data;
          if (msg.shared !== false || !ref || c.owners.size >= 128) c.shared = true;
          if (ref && c.owners.size < 128) c.owners.add(ref);
          return;
        }
        if (msg.type === "codexAlive" && attached.codex) {
          if (Number.isSafeInteger(msg.probe) && msg.probe > answered && msg.probe <= probe) answered = msg.probe;
          return;
        }
        if (msg.type === "close") return void stopInstance(attached);
        if (msg.type === "history") {
          if (historyCenter && attached.history && attached.workerId && !attached.replaying &&
              registerHistory(dir, historyCenter, attached.workerId, attached.history, msg.entry)) {
            send(socket, { type: "history_ack", id: msg.entry.id });
          }
          return;
        }
        if (msg.type === "activity" && ["idle", "running", "approval"].includes(msg.value)) {
          attached.activity = msg.value;
          return;
        }
        if (msg.type !== "in") return;
        if (attached.isolated && activeRuntimeIdentity() !== ccRuntime) {
          send(socket, { type: "error", code: "refused", message: "Claude runtime changed" });
          return stopInstance(attached);
        }
        if (attached.replaying) return fail("refused", "input before replay completed");
        if (!Number.isSafeInteger(msg.seq) || msg.seq <= 0 || typeof msg.line !== "string" || msg.line.includes("\n"))
          return fail("refused", "invalid in message");
        const received = attached.inSeq + pending.size;
        if (msg.seq <= received) return;
        if (msg.seq !== received + 1) return fail("refused", "gap in daemon input");
        if (!attached.inputBlocked) return writeInput(attached, msg.seq, msg.line);
        pendingBytes += cost(msg.line);
        if (pendingBytes > limit) return fail("refused", "daemon input queue full");
        pending.set(msg.seq, msg.line);
        return;
      }

      if (req.launcherChange === true) {
        if (changingLauncher || stopping || reloadPending || queries) return endJson({ busy: true });
        const live = [...instances.values()];
        if (live.some(i => !i.drain || i.replaying || i.state !== "running" || i.activity !== "idle"))
          return endJson({ busy: true });
        parser.stop();
        if (live.length || closing) {
          for (const i of live) send(i.client, { type: "drain" });
          return void socket.end("draining\n");
        }
        changingLauncher = true;
        socket.once("close", () => { changingLauncher = false; setImmediate(reloadWhenIdle); });
        return void socket.write("ready\n");
      }
      if (changingLauncher && (req.versions || req.catalog || req.usage || req.type === "hello"))
        return fail("busy", "Claude launcher update in progress");
      if (req.nightly) {
        if (nightly || changingLauncher || stopping || reloadPending) return endJson({ blocked: "busy" });
        const controller = nightly = new AbortController();
        parser.stop();
        querying = true;
        queries++;
        const cancel = () => controller.abort("cancelled");
        socket.once("end", cancel).once("close", cancel).once("error", cancel);
        void runNightly(req.nightly, controller, serviceEnv(),
          async () => (await usage.query("cc", true)).cc,
          () => [...instances.values()].some(i => i.state !== "exited" && i.activity !== "idle"),
          event => { socket.write(JSON.stringify(event) + "\n"); })
          .then(result => endJson(result), () => endJson({ failed: "runtime" }))
          .finally(() => {
            socket.off("end", cancel).off("close", cancel).off("error", cancel);
            nightly = undefined;
            queries--;
            setImmediate(reloadWhenIdle);
          });
        return;
      }
      if (req.versions === "all" || backends.includes(req.versions)) {
        parser.stop();
        querying = true;
        queries++;
        const names = req.versions === "all" ? backends : backends.filter(b => b === req.versions);
        void Promise.all(names.map(async name => [name, await version(name).catch(() => ({}))]))
          .then(results => endJson(Object.fromEntries(results)))
          .finally(() => { queries--; setImmediate(reloadWhenIdle); });
        return;
      }
      if (req.catalog === "cc" || req.catalog === "grok" || req.usage === "all" || backends.includes(req.usage)) {
        parser.stop();
        querying = true;
        queries++;
        const task = req.catalog === "grok" || req.catalog === "cc"
          ? catalog.query(req.catalog, req.refresh === true, req.scope)
          : usage.query(req.usage, req.refresh === true);
        void task.then(result => endJson(result), () => fail("refused", "query failed"))
          .finally(() => { queries--; setImmediate(reloadWhenIdle); });
        return;
      }
      if (req.version || req.status) {
        const current = { ...info, ccRuntime: runtimeIdentity() };
        return endJson(req.status ? {
          ...current, ccStartupFailure: startupFailure(), reloadPending, queries, closing, lingerMs,
          instances: [...instances.values()].map(({ id, workerId, state, child, cwd, started, baseSeq, outSeq, inSeq, bytes, activity, detachedAt }): InstanceInfo =>
            ({ id, workerId, state, pid: child.pid, cwd, started, baseSeq, outSeq, inSeq, bytes, activity, detachedAt })),
        } : current);
      }
      if (req.codexRecovery) {
        const q = recoveryRequest.safeParse(req.codexRecovery).data;
        if (!q || q.center !== nodeId()) return fail("refused", "Invalid recovery scope");
        const matches = [...instances.values()].filter(i => i.state !== "exited" &&
          i.workerId === q.worker && i.centerId === q.center && i.boundWorkerId === q.worker && i.codex?.owners.has(q.owner));
        const inst = matches[0], c = inst?.codex;
        if (!inst || !c) return endJson({ state: q.release ? "changed" : "absent" });
        if (matches.length !== 1 || c.shared || c.owners.size !== 1) return endJson({ state: "shared" });
        if (inst.state !== "detached" || inst.client || inst.replaying || !inst.detachedAt || !c.disconnectId)
          return endJson({ state: "connected", activity: inst.activity });
        const elapsedMs = Math.max(0, Date.now() - inst.detachedAt);
        if (!q.release) return endJson({ state: "detached", lastActivity: c.lastActivity, elapsedMs,
          remainingMs: Math.max(0, lingerMs - elapsedMs), disconnectId: c.disconnectId });
        // No await between the final ownership/attachment check and removal.
        if ((q.release !== true && q.release !== c.disconnectId) || elapsedMs >= lingerMs ||
            inst.child.exitCode !== null || inst.child.signalCode !== null)
          return endJson({ state: "changed" });
        querying = true;
        parser.stop();
        void inst.reaped.then(() => endJson({ state: "released" }));
        stopInstance(inst);
        return;
      }
      if (typeof req.kill === "string") {
        const inst = instances.get(req.kill);
        if (inst) stopInstance(inst);
        return endJson(inst ? { ok: true } : { gone: true });
      }
      if (req.reload) {
        reloadPending = true;
        for (const inst of instances.values()) if (inst.drain && !inst.replaying) send(inst.client, { type: "drain" });
        return endJson({ ok: true, pending: Boolean(instances.size || queries || closing) }, () => setImmediate(reloadWhenIdle));
      }
      if (req.stop) { socket.once("close", shutdown); return endJson({ ok: true, pid: process.pid }, shutdown); }
      if (req.type !== "hello" || req.protocol !== PROTOCOL) {
        const msg = typeof req.since === "number" || req.type === "hello"
          ? `protocol mismatch (expected ${PROTOCOL}, got ${req.protocol ?? 1}); run cli-remote daemon install on host`
          : "invalid request";
        return fail("refused", msg);
      }
      if (typeof req.id !== "string" || !req.id || !Number.isInteger(req.out) || req.out < 0) return fail("refused", "invalid hello");

      if (req.centerId !== undefined && req.centerId !== nodeId()) return fail("refused", "center identity changed");
      if (req.attachKey !== undefined && (typeof req.attachKey !== "string" || req.attachKey.length !== 36))
        return fail("refused", "invalid attach key");
      if (req.worker !== undefined && typeof req.worker?.id !== "string") return fail("refused", "invalid worker");
      const epoch = req.codexEpoch;
      if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch <= 0 || req.steal ||
          !req.attachKey ||
          (req.spawn && (req.spawn.argv?.[0] !== "cli-remoted" || req.spawn.argv?.[1] !== "codex-relay"))))
        return fail("refused", "invalid Codex attachment");
      let inst = instances.get(req.id);
      if (!inst) {
        if (req.out !== 0 || !req.spawn) return fail("gone", "session not found");
        const peer = req.clientVersion ?? req.worker?.version;
        if (peer && peer !== pkg.version) return fail("refused", "cli-remote version mismatch. Sync the worker and reload the center daemon");
        if (req.spawn.claude && (req.centerId !== nodeId() || (req.worker && req.worker.id !== req.spawn.claude.worker) ||
            typeof req.attachKey !== "string" || req.attachKey.length !== 36)) {
          return fail("refused", "invalid Claude attach");
        }
        // A delayed deletion must never erase a replacement's output.
        if (pendingDrops.has(req.id) && !discard(req.id)) return fail("refused", "replay cleanup pending");
        const created = start(req.id, req.spawn, req.attachKey);
        if ("error" in created) return fail("refused", created.error);
        inst = created;
        inst.centerId = req.centerId;
        inst.boundWorkerId = req.worker?.id;
        if (epoch !== undefined) inst.codex = { owners: new Set(), shared: false, epoch: 0 };
      }
      // Check before exposing cursors, evicting a live client or replaying.
      // Legacy v2 connections without a key may only resume keyless instances.
      if (inst.attachKey !== req.attachKey || inst.centerId !== req.centerId || inst.boundWorkerId !== req.worker?.id)
        return fail("refused", "connection identity changed");
      // Stale SSH handshakes must never displace a newer transport.
      if (inst.codex ? epoch === undefined || epoch <= inst.codex.epoch : epoch !== undefined)
        return fail("refused", "invalid or stale Codex connection");
      if (inst.isolated && activeRuntimeIdentity() !== ccRuntime) {
        return fail("refused", "Claude runtime or connection changed");
      }
      if (req.out < inst.baseSeq || req.out > inst.outSeq) return fail("gone", "output sequence out of range or trimmed");
      if (inst.state === "exited" && req.out === inst.outSeq && !inst.stderrPending && inst.exitDelivered) return fail("gone", "session exited");
      if (inst.codex) {
        inst.codex.epoch = epoch;
        inst.codex.disconnectId = undefined;
        inst.activity = undefined;
        // Retire the old transport only after checking ownership and cursor.
        // The child and both sequence spaces survive the switch.
        const old = inst.client;
        inst.drop?.();
        old?.destroy();
      } else if (inst.client && !inst.client.destroyed) {
        if (inst.isolated) return fail("busy", CLAUDE_ATTACHED);
        if (!req.steal) return fail("busy", ATTACHED);
        send(inst.client, { type: "error", code: "busy", message: "session stolen" });
        inst.drop?.();
      }

      clearTimeout(inst.linger);
      // Registration may fail on a read-only or full disk. The in-memory
      // connection binding above still applies, independent of diagnostics.
      if (req.worker) {
        try {
          inst.workerId = registerWorker(req.worker);
          if (inst.history && req.centerId && historyEnabled(dir)) historyCenter = req.centerId;
        }
        catch { console.error("cli-remoted: could not record worker"); }
      }
      logEvent("channel", "attached");
      attached = inst;
      if (inst.state !== "exited") inst.state = "running";
      inst.client = socket;
      inst.detachedAt = undefined;
      // A control message, never part of the vendor stream or replay cursor.
      // Notify reconnecting workers only after replaying their missed output.
      inst.drain = req.drain === true;
      inst.replaying = true;
      inst.child.stdout?.pause();
      socket.pause();
      parser.setMaxBytes(limit);
      inst.flushInput = flushInput;
      const onClose = () => {
        if (inst.client === socket) inst.drop?.(false);
      };
      inst.drop = (end = true) => {
        if (inst!.client !== socket) return;
        parser.stop();
        clearInterval(probeTimer);
        socket.off("close", onClose).off("error", onClose);
        pending.clear();
        inst!.flushInput = undefined;
        inst!.client = inst!.drop = undefined;
        socket.off("drain", pump);
        inst!.replaying = false;
        inst!.child.stdout?.resume();
        if (end) socket.end();
        else if (inst!.state === "running") detachInst(inst!);
        else setLinger(inst!, () => forget(inst!));
      };
      socket.on("close", onClose).on("error", onClose);
      // The client holds unacknowledged inputs until the entire replay is verified.
      // A detached child may have already exited, including with status zero.
      let cursor: number = req.out;
      if (inst.codex) {
        // An SSH proxy may keep the socket open forever, even mid-replay.
        // Do not interleave probes with replay. Only expire the transport.
        let previous = cursor, stalled = 0;
        probeTimer = setInterval(() => {
          if (inst.client !== socket) return;
          if (inst.replaying) {
            stalled = previous === cursor ? stalled + 1 : 0;
            previous = cursor;
            if (stalled < 3) return;
          } else if (probe - answered < 2) {
            send(socket, { type: "codexProbe", probe: ++probe });
            return;
          }
          inst.drop?.(false);
          socket.destroy();
        }, probeMs).unref();
      }
      const pump = () => {
        if (inst.client !== socket || socket.destroyed) return;
        try {
          if (cursor < inst.outSeq) {
            cursor = spool.replay(inst.id, cursor, (seq, line) =>
              socket.write(encodeMsg({ type: "out", seq, line })), inst.outSeq);
            if (socket.writableNeedDrain) { socket.once("drain", pump); return; }
            if (cursor !== inst.outSeq) throw new Error("incomplete replay");
          }
        } catch {
          logEvent("channel", "failed");
          fail("gone", "daemon replay failed or incomplete");
          inst.drop?.(false);
          return;
        }
        inst.replaying = false;
        if (req.replay) send(socket, { type: "replayed", out: cursor, bytes: inst.bytes, lingerMs });
        if (inst.state === "exited") {
          deliverExit(inst, socket);
          inst.drop?.();
          return inst.exitDelivered ? forget(inst) : setLinger(inst, () => forget(inst));
        }
        flushStderr(inst);
        if (reloadPending && inst.drain) send(socket, { type: "drain" });
        inst.child.stdout?.resume();
        socket.resume();
        if (socket.readableEnded) socket.end();
      };
      send(socket, { type: "ok", protocol: PROTOCOL, in: inst.inSeq, history: historyCenter ? true : undefined });
      pump();
    };

    const parser = createLineParser(
      onLine,
      (err) => { if (!attached || attached.client === socket) fail("refused", err.message); },
      HANDSHAKE_MAX_BYTES,
    );
    socket.on("data", parser.push).on("end", () => {
      parser.stop();
      // ask() half-closes after writing. Keep the reply side open for async quota reads.
      if (attached) socket.end();
      else if (!querying) socket.destroy();
    });
  }
  ready.resolve();

  process.on("SIGHUP", () => {}).on("SIGTERM", shutdown).on("SIGINT", shutdown);
  await new Promise<void>(() => {});
}

/** Remote door invoked by `cli-remoted attach`: pure dumb stdio <-> daemon.sock pipe. */
export async function door(dir = daemonDir()): Promise<void> {
  const sockPath = join(dir, "daemon.sock");
  let socket: Socket;
  try { socket = await dial(sockPath); } catch (err) {
    if (!["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    startDaemon(dir);
    socket = await poll(() => dial(sockPath), 5000, "cli-remoted: daemon did not start").catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
  }
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    socket.destroy();
    !process.stdout.writable || process.stdout.isTTY ? process.exit(code) : process.stdout.end(() => process.exit(code));
  };
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
  socket.on("end", () => finish(0)).on("close", () => finish(0)).on("error", () => finish(1));
  process.stdout.on("error", () => finish(0));
  process.stdin.on("error", () => {});
  await new Promise<void>(() => {});
}
