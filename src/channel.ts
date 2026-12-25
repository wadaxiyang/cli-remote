import { recoveryOwner } from "./codex/recovery";
import pkg from "../package.json";
import { linkMetrics, linkState, type Activity } from "./connections";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { paseoView } from "./history-registration";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { boundWorker } from "./registry";
import { ATTACHED, CLAUDE_ATTACHED, createLineParser, DEFAULT_SPOOL_BYTES, encodeMsg, HANDSHAKE_MAX_BYTES, PROTOCOL, quote, REMOTE_PATH, spoolBytes, type ServerMsg, type SpawnSpec } from "./wire";

type Listener = (event: "exit" | "error", listener: (...args: any[]) => void) => unknown;
export type DrainWhenIdle = (idle: () => boolean, close: () => void, activity?: () => Activity) => void;
export type SpawnLike = {
  registerSession?: (id: string) => void;
  drainWhenIdle?: DrainWhenIdle;
  stdin: Writable | null; stdout: Readable | null;
  readonly killed: boolean; readonly exitCode: number | null; readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): boolean;
  on: Listener; once: Listener; off: Listener;
  sendLine?: (line: string) => void;
  onLine?: (cb: (line: string) => void, onFlush: () => Writable | undefined, onEnd: () => void) => void;
};

// A caller may hold *new* work outside the channel until reattachment
// settles. Never expose the input queue to a replacement process.
// A long outage may span many cancelled prompts. Remove their waiters
// immediately instead of retaining a Promise.race per prompt until replay.
export function replayBarrier() {
  const { promise, resolve } = Promise.withResolvers<void>();
  const waiters = new Set<() => void>();
  let settled = false;
  return {
    promise,
    resolve() {
      settled = true;
      resolve();
      for (const wake of waiters) wake();
    },
    wait(signal?: AbortSignal) {
      if (!signal || settled) return promise;
      return new Promise<void>(done => {
        const wake = () => {
          waiters.delete(wake);
          signal.removeEventListener("abort", wake);
          done();
        };
        if (signal.aborted) return wake();
        waiters.add(wake);
        signal.addEventListener("abort", wake);
      });
    },
  };
}
export type Reattachment = { pending?: ReturnType<typeof replayBarrier>; missing?: boolean };
export type ChannelOptions = {
  reattachment?: Reattachment;
  onReconnecting?: (pending: boolean) => void;
  ssh: string[]; workerHost?: string; secondary?: boolean; spawn: SpawnSpec; signal?: AbortSignal; steal?: boolean;
  remoteCommand?: string; killCommand?: (id: string) => string; onReject?: () => void;
};

// On disconnect the final SSH command may be the only way to release
// the remote instance before its TTL. Keep it referenced until reaped.
// Claude explicitly exits after disposal, so it must join these tasks too.
const active = new Set<() => void>();
const closing = new Set<Promise<void>>();
export async function shutdownChannels() {
  // The SDK may defer its last kill() until the process exit event. Begin
  // all remaining closes before joining the SSH cleanup processes.
  for (const stop of active) stop();
  await Promise.all(closing);
}

function retire(proc: ChildProcess, graceMs: number, signal: NodeJS.Signals = "SIGTERM") {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  closing.add(promise);
  let timer: ReturnType<typeof setTimeout>;
  const kill = (sig: NodeJS.Signals) => {
    if (proc.exitCode === null && proc.signalCode === null) try { proc.kill(sig); } catch {}
  };
  const stop = () => {
    kill(signal);
    timer = setTimeout(() => {
      kill("SIGKILL");
      // A descendant may have inherited a pipe even after SSH has exited.
      proc.stdin?.destroy();
      proc.stdout?.destroy();
      proc.stderr?.destroy();
    }, 750);
  };
  proc.once("close", () => {
    clearTimeout(timer);
    closing.delete(promise);
    resolve();
  });
  if (graceMs) timer = setTimeout(stop, graceMs);
  else stop();
}

/** Reconnecting NDJSON channel to the remote `cli-remoted attach` door with bidirectional sequence resume. */
export function channel(opts: ChannelOptions): SpawnLike & { drainWhenIdle: DrainWhenIdle; canDrain: () => boolean; openingThread: () => void; registerSession: (id: string) => void } {
  const id = randomUUID();
  // The instance ID is visible in daemon status. Keep a separate capability
  // for all retries, including a lost first handshake reply.
  const attachKey = randomUUID();
  const codex = opts.spawn.argv[0] === "cli-remoted" && opts.spawn.argv[1] === "codex-relay";
  let epoch = 0;
  const steal = opts.steal ?? (Bun.env.CLI_REMOTE_STEAL === "1" || Bun.env.CLI_REMOTE_STEAL === "true");
  const dataMaxBytes = Math.max(spoolBytes(), DEFAULT_SPOOL_BYTES);
  const stdin = new PassThrough(), stdout = new PassThrough(), events = new EventEmitter();
  const track = opts.workerHost && !opts.secondary;
  const attachment = opts.reattachment;
  const settled = () => {
    if (!attachment?.pending) return;
    attachment.pending.resolve();
    attachment.pending = undefined;
  };
  const inQueue = new Map<number, string>();
  // Optional control frames have their own acknowledgements. They cannot advance
  // the input cursor or block replay, draining, or closing the vendor channel.
  const history = new Map<string, string>();
  let worker: ReturnType<typeof boundWorker>;
  let historyWorker: string | undefined, indexing = false;
  let busyRetries = 0;
  let lastOut = 0, nextIn = 0, attempt = 0, connectedOnce = false, attempted = false, ready = false, finished = false, killed = false;
  let exitCode: number | null = null, signalCode: NodeJS.Signals | null = null, chunkOut = "";
  let child: ChildProcess | undefined, reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  const control = (line: string) => {
    const output = child?.stdin;
    if (!ready || !output?.writable) return;
    const blocked = output.writableNeedDrain;
    if (!output.write(line) && !blocked) output.once("drain", flushInput);
  };
  const sendHistory = (line: string) => {
    if (indexing) control(line);
  };
  // Announce a second thread before its RPC can reach the relay. A dropped
  // response must never leave a multi-session instance eligible for release.
  const owners = new Set<string>();
  let opened = false, shared = false;
  const announce = (owner?: string) => {
    control(encodeMsg({ type: "codexOwner", owner, shared }));
  };
  const openingThread = () => {
    if (opened && !shared) { shared = true; announce(); }
    opened = true;
  };
  const registerSession = (id: string) => {
    if (codex && !finished && opts.workerHost && worker && process.env.CLI_REMOTE_CENTER_ID && owners.size < 128) {
      try {
        const ref = recoveryOwner(opts.workerHost, id, true);
        if (ref && !owners.has(ref)) {
          shared ||= owners.size > 0;
          owners.add(ref);
          announce(ref);
        }
      } catch { shared = true; announce(); }
    }
    if (!indexing || finished || history.has(id) || history.size >= 128) return;
    try {
      const cwd = realpathSync(process.cwd());
      const entry = { id, cwd, view: paseoView(cwd, process.env.PASEO_WORKSPACE_ID) };
      const line = encodeMsg({ type: "history", entry });
      history.set(id, line);
      sendHistory(line);
    } catch { /* Optional local metadata. */ }
  };
  // A sink can outlive many SSH attachments and may never drain on cancel.
  // Remove its listener as soon as this transport stops owning output.
  let releaseOutput: (() => void) | undefined;
  const pauseOutput = (target: Writable) => {
    const source = child?.stdout;
    if (!source || releaseOutput) return;
    source.pause();
    const resume = () => {
      target.off("drain", resume);
      releaseOutput = undefined;
      source.resume();
    };
    releaseOutput = resume;
    target.once("drain", resume);
  };
  let sink = {
    line: (l: string) => { chunkOut += `${l}\n`; },
    flush: () => {
      if (!chunkOut) return;
      if (!stdout.write(chunkOut)) pauseOutput(stdout);
      chunkOut = "";
    },
    end: () => { sink.flush(); stdout.end(); },
  };

  // Bound the daemon's pending data while its child is blocked. Control
  // frames stay independent. A single larger line can still travel alone.
  const windowBytes = 1024 * 1024, windowLines = 256;
  let queued = 0, acknowledged = 0, sent = 0, outstanding = 0;
  const flushInput = () => {
    const output = child?.stdin;
    if (!ready || !output?.writable || output.writableNeedDrain) return;
    while (sent < nextIn && sent - acknowledged < windowLines) {
      const line = inQueue.get(sent + 1)!;
      const size = Buffer.byteLength(line) + 1;
      if (outstanding && outstanding + size > windowBytes) return;
      sent++;
      outstanding += size;
      if (!output.write(encodeMsg({ type: "in", seq: sent, line }))) {
        output.once("drain", () => { if (child?.stdin === output) flushInput(); });
        break;
      }
    }
  };
  let drain: { idle: () => boolean; close: () => void; activity?: () => Activity } | undefined;
  let drainTimer: ReturnType<typeof setInterval> | undefined;
  let lastContact: number | undefined, replayBytes: number | undefined, lingerMs: number | undefined;
  let lastActivity: Activity | undefined, sample: ReturnType<typeof setTimeout> | undefined;
  // Coalesce activity changes. A Codex probe also refreshes the last reported state.
  const report = () => {
    clearTimeout(sample);
    sample = undefined;
    if (!track || finished) return;
    const activity = drain?.activity?.();
    if (activity && activity !== lastActivity && ready && child?.stdin?.writable && !child.stdin.writableNeedDrain) {
      control(encodeMsg({ type: "activity", value: activity }));
      lastActivity = activity;
    }
    linkMetrics({ lastContact, replayBytes, lingerMs, pendingInputs: inQueue.size, activity, reloadPending: !!drainTimer });
  };
  const changed = () => {
    if (track && !sample && !finished) sample = setTimeout(report, 250).unref();
  };
  const cancelDrain = () => {
    clearInterval(drainTimer);
    drainTimer = undefined;
  };
  const canDrain = () => Boolean(drainTimer && ready && !finished && child?.stdin?.writable &&
    child.stdout?.readable && !inQueue.size);
  // Only poll local adapter state while an update is pending. Give the
  // adapter time to finish forwarding the final reply and saving history.
  const requestDrain = () => {
    if (drainTimer) return;
    changed();
    let idle = false;
    drainTimer = setInterval(() => {
      if (!canDrain() || !drain?.idle()) {
        idle = false;
        return;
      }
      if (!idle) { idle = true; return; }
      cancelDrain();
      console.error("cli-remote: closing idle connection for center update. Reopen the session after updating the worker.");
      drain.close();
    }, 1000).unref();
  };
  const ack = (seq: number) => {
    if (!Number.isSafeInteger(seq) || seq < acknowledged || seq > sent) return false;
    while (acknowledged < seq) {
      const key = ++acknowledged;
      const size = Buffer.byteLength(inQueue.get(key)!) + 1;
      outstanding -= size;
      queued -= Math.max(64, size);
      inQueue.delete(key);
    }
    if (stdin.isPaused() && queued < dataMaxBytes / 4) stdin.resume();
    return true;
  };
  const finish = (code: number | null, signal: NodeJS.Signals | null = null, err?: Error) => {
    if (finished) return;
    finished = true;
    releaseOutput?.();
    stdinParser.stop();
    inQueue.clear();
    history.clear();
    active.delete(stop);
    clearTimeout(sample);
    cancelDrain();
    if (track) linkState((err && !killed) || code ? "failed" : "closed");
    ready = false;
    clearTimeout(reconnectTimer);
    opts.signal?.removeEventListener("abort", onAbort);
    exitCode = code;
    signalCode = signal;
    sink.end();
    err ? events.emit("error", err) : events.emit("exit", code, signal);
    settled();
  };
  const stop = (sig: NodeJS.Signals = "SIGTERM", err?: Error) => {
    if (finished) return false;
    killed = true;
    const proc = child;
    child = undefined;
    if (ready && proc?.stdin?.writable) {
      proc.stdin.end(encodeMsg({ type: "close" }));
      retire(proc, 1500);
    } else {
      if (proc) retire(proc, 0, sig);
      if (attempted) {
        const [cmd, ...base] = opts.ssh;
        const p = spawn(cmd!, [...base, opts.killCommand ? opts.killCommand(id) : `${REMOTE_PATH} exec cli-remoted kill ${quote(id)}`], { stdio: "ignore", windowsHide: true });
        p.on("error", () => {});
        retire(p, 3000);
      }
    }
    finish(null, sig, err);
    return true;
  };
  const onAbort = () => {
    const r = opts.signal?.reason;
    stop("SIGTERM", r instanceof Error ? r : Object.assign(new Error("Aborted"), { name: "AbortError" }));
  };
  const pushIn = (line: string) => {
    if (finished) return;
    // Account for the map entry even for empty or very short lines.
    queued += Math.max(64, Buffer.byteLength(line) + 1);
    if (queued > dataMaxBytes) return void stop("SIGTERM", new Error("daemon input queue full"));
    inQueue.set(++nextIn, line);
    if (queued >= dataMaxBytes / 2) stdin.pause();
    changed();
    flushInput();
  };
  const stdinParser = createLineParser(pushIn, () => {
    stop("SIGTERM", new Error("daemon input line too long"));
  }, dataMaxBytes);
  stdin.on("data", stdinParser.push).on("end", stdinParser.flush).on("error", () => {});

  const connect = () => {
    if (finished) return;
    attempted = true;
    const [cmd, ...base] = opts.ssh;
    const proc = spawn(cmd!, [...base, opts.remoteCommand ?? `${REMOTE_PATH} exec cli-remoted attach`], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child = proc;
    let handshaked = false, busy = false;
    const resumed = connectedOnce;
    proc.stdin!.on("error", () => {});
    proc.stderr!.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    worker = undefined;
    try { worker = opts.workerHost ? boundWorker(opts.workerHost) : undefined; }
    catch { console.error("cli-remote: worker identity unavailable"); }
    proc.stdin!.write(encodeMsg({ type: "hello", codexEpoch: codex ? ++epoch : undefined, attachKey, replay: true, centerId: process.env.CLI_REMOTE_CENTER_ID, drain: true, clientVersion: pkg.version, worker, protocol: PROTOCOL, id, out: lastOut, ...(connectedOnce ? {} : { spawn: opts.spawn }), ...(steal ? { steal: true } : {}) }));

    const detach = () => {
      cancelDrain();
      parser.stop();
      ready = false;
      if (child === proc) child = undefined;
      releaseOutput?.();
    };
    const reject = (msg: string, code: number) => {
      console.error(`cli-remote: ${msg}`);
      if (!connectedOnce) opts.onReject?.();
      if (track) linkState("failed", 0, /replay|gap|missing final/.test(msg) ? "replay" :
        msg.includes("identity") ? "identity" : msg.includes("session busy") ? "busy" :
        msg.includes("session gone") ? "gone" : msg.includes("refused") ? "refused" : "protocol");
      detach();
      retire(proc, 0);
      finish(code, null);
    };
    const installHint = "; run `cli-remote daemon install` on the remote host";
    const parser = createLineParser(
      (raw) => {
        if (finished || child !== proc || (!raw && handshaked)) return;
        let m: Record<string, any>;
        try { m = JSON.parse(raw); } catch {
          return reject(handshaked ? "invalid daemon message" : `invalid daemon response${installHint}`, 1);
        }
        if (!m || typeof m !== "object" || Array.isArray(m)) return reject("invalid daemon message", 1);
        if (m.type === "error" && typeof m.code === "string" && typeof m.message === "string") {
          // A server-side SSH process can outlive the broken client socket.
          // Give it a bounded chance to detach. Reuse the normal backoff,
          // original key and cursors. Never request a takeover on our own.
          if (resumed && !handshaked && m.code === "busy" && busyRetries < 4 &&
              (m.message === ATTACHED || m.message === CLAUDE_ATTACHED)) {
            busy = true;
            busyRetries++;
            parser.stop();
            proc.stdin!.end();
            retire(proc, 500);
            return;
          }
          // Other "gone" replies include replay gaps and exits. None of those
          // confirms that a previously attached instance is absent.
          if (attachment && resumed && !handshaked && m.code === "gone" && m.message === "session not found")
            attachment.missing = true;
          return reject(`remote session ${m.code}: ${m.message}`, 1);
        }
        if (!handshaked) {
          if (m?.type !== "ok" || m.protocol !== PROTOCOL || typeof m.in !== "number") {
            const got = typeof m?.protocol === "number" ? `protocol ${m.protocol}` : "legacy response";
            return reject(`daemon protocol mismatch (expected protocol ${PROTOCOL}, got ${got})${installHint}`, 1);
          }
          handshaked = connectedOnce = true;
          parser.setMaxBytes(dataMaxBytes);
          if (!ack(m.in)) return reject("invalid daemon input cursor", 1);
          if (!resumed) historyWorker = worker?.id;
          indexing = m.history === true && !!worker && worker.id === historyWorker &&
            !!process.env.CLI_REMOTE_CENTER_ID && process.env.CLI_REMOTE_HISTORY !== "off";
          return;
        }
        if (m.type === "replayed") {
          if (ready || m.out !== lastOut) return reject("incomplete daemon replay", 1);
          ready = true;
          lingerMs = m.lingerMs;
          replayBytes = m.bytes;
          lastActivity = undefined;
          attempt = busyRetries = 0;
          sent = acknowledged;
          outstanding = 0;
          settled();
          if (resumed) opts.onReconnecting?.(false);
          if (track && (resumed || opts.spawn.argv[0] === "claude")) linkState("connected");
          if (codex) {
            if (shared) announce();
            for (const ref of owners) announce(ref);
          }
          flushInput();
          if (indexing) for (const line of history.values()) sendHistory(line);
          return;
        }
        const msg = m as ServerMsg;
        if (!ready && msg.type !== "out" && msg.type !== "stderr") return reject("missing daemon replay confirmation", 1);
        if (msg.type === "codexProbe" && codex) {
          if (proc.stdin.writable && !proc.stdin.writableNeedDrain) {
            control(encodeMsg({ type: "codexAlive", probe: msg.probe }));
            lastActivity = undefined;
          }
          return;
        }
        if (msg.type === "drain") return requestDrain();
        if (msg.type === "history_ack") { history.delete(msg.id); return; }
        if (msg.type === "out") {
          if (!Number.isSafeInteger(msg.seq) || msg.seq !== lastOut + 1) return reject("gap in daemon output", 1);
          if (typeof msg.line !== "string" || msg.line.includes("\n")) return reject("invalid daemon output", 1);
          lastOut = msg.seq;
          if (msg.bytes != null) replayBytes = msg.bytes;
          sink.line(msg.line);
        } else if (msg.type === "ack_in") {
          if (!ack(msg.seq)) return reject("invalid daemon acknowledgement", 1);
          flushInput();
        } else if (msg.type === "stderr") {
          if (typeof msg.text !== "string") return reject("invalid daemon diagnostic", 1);
          process.stderr.write(msg.text);
        } else if (msg.type === "exit") {
          if (msg.out !== lastOut) return reject("missing final daemon output", 1);
          if (msg.code === null ? typeof msg.signal !== "string" || !msg.signal :
              !Number.isSafeInteger(msg.code) || msg.signal !== null) return reject("invalid daemon exit", 1);
          detach();
          try { proc.stdin!.end(); } catch {}
          retire(proc, 500);
          finish(msg.code, msg.signal);
        }
      },
      (err) => { if (!finished && child === proc) reject(handshaked ? `daemon stream error: ${err.message}` : `daemon handshake failed: ${err.message}`, 1); },
      HANDSHAKE_MAX_BYTES,
    );
    const onEnd = (err?: Error) => {
      if (finished || child !== proc) return;
      if (!connectedOnce && proc.exitCode === 127) return reject("cli-remoted missing" + installHint, 127);
      detach();
      if (err && !connectedOnce && (err as NodeJS.ErrnoException).code === "ENOENT") return finish(null, null, err);
      if (attachment && connectedOnce) attachment.pending ??= replayBarrier();
      if (connectedOnce && !attempt) opts.onReconnecting?.(true);
      const delay = Math.min(3000, 500 * 2 ** attempt++) * (0.75 + Math.random() / 2);
      if (track) {
        report();
        linkState(connectedOnce ? "reconnecting" : "connecting", attempt, busy ? "busy" : proc.exitCode === 255 ? "ssh" : "transport", Date.now() + Math.ceil(delay));
      }
      reconnectTimer = setTimeout(connect, delay);
    };
    proc.stdout!.on("data", (c: Buffer) => {
      if (finished || child !== proc) return;
      lastContact = Date.now();
      parser.push(c);
      sink.flush();
      changed();
    });
    proc.on("error", onEnd).on("close", () => onEnd());
  };

  active.add(stop);
  if (opts.signal?.aborted) queueMicrotask(onAbort);
  else { opts.signal?.addEventListener("abort", onAbort, { once: true }); connect(); }

  return {
    stdin, stdout, registerSession, openingThread,
    get killed() { return killed; }, get exitCode() { return exitCode; }, get signalCode() { return signalCode; },
    kill: (signal) => stop(signal),
    canDrain,
    drainWhenIdle: (idle, close, activity) => { drain = { idle, close, activity }; changed(); },
    on: (e, l) => events.on(e, l), once: (e, l) => events.once(e, l), off: (e, l) => events.off(e, l),
    sendLine: pushIn,
    onLine: (line, flush, end) => {
      sink = { line, end, flush: () => {
        const blocked = flush();
        if (blocked) pauseOutput(blocked);
      } };
    },
  };
}
