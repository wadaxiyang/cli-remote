// Linux-only soak. Emit aggregate JSONL on stdout, never raw ACP/SSH traffic.
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delayMs } from "node:timers/promises";
import { DEFAULT_SPOOL_BYTES } from "../src/wire";
import { laboratory } from "../test/e2e/reliability";
import { nativeModels } from "../test/e2e/native-models";
import { until } from "../test/e2e/transport";
import { cleanupState, pressure, readProcessTree, resources } from "./reliability-proc";

function option(name: string, fallback: number, max: number) {
  const n = Number(process.env["SOAK_" + name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error("invalid SOAK_" + name);
  return n;
}
const duration = option("SECONDS", 60, 604800);
const workers = option("WORKERS", 2, 12);
const turns = option("TURNS", 5, 1000);
const interval = option("INTERVAL_MS", 1000, 60000);
const spoolBytes = option("SPOOL_BYTES", DEFAULT_SPOOL_BYTES, DEFAULT_SPOOL_BYTES);
const real = process.env.CLI_REMOTE_TEST_SSH === "1";
const native = process.env.SOAK_NATIVE === "1";
if (native && workers !== 2) throw Error("SOAK_NATIVE requires two workers");
const approvalMs = process.env.SOAK_APPROVAL_MS ? option("APPROVAL_MS", 1, 3000) : 0;
const watchAuth = process.env.SOAK_WATCH_AUTH === "1";
if (watchAuth && !(native && real && approvalMs)) throw Error("auth observation needs native SSH with an approval wait");
let stage = "setup";
if (process.platform !== "linux" || process.env.CLI_REMOTE_TEST_BIN) throw Error("run the source fixture on Linux");

class CheckFailure extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new CheckFailure(reason);
}

// Never serialize an arbitrary error: it could contain credentials or frames.
function reason(error: unknown) {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof Error && /^timeout: (worker append|worker read|worker readiness|SSH cut|disconnect|replay|idle)$/.test(error.message)) return error.message;
  if (error instanceof Error && /^bad exit: code=(null|[0-9]+) signal=(null|SIG[A-Z]{1,12}) timeout=(request|close|none)$/.test(error.message)) return error.message;
  if (error instanceof Error && /^((incomplete|empty|unexpected) read observation|cannot (watch test marker|open inotify))$/.test(error.message)) return error.message;
  for (const code of ["ENOENT", "EACCES", "EPERM", "ENOEXEC", "EAGAIN", "ESRCH", "ENOTDIR", "EIO", "ENOSPC"]) {
    if ((error as NodeJS.ErrnoException)?.code === code) return code;
  }
  return "fixture failed";
}

function files(root: string) {
  let bytes = 0, files = 0, dbBytes = 0, temporary = 0;
  let pluginBytes = 0, historyBytes = 0, bunCacheBytes = 0, codexDbBytes = 0;
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    try {
      const info = lstatSync(join(root, file));
      if (!info.isFile()) continue;
      if (file.startsWith("center/.codex/.tmp/plugins/")) pluginBytes += info.size;
      if (/^(?:center\/\.codex\/sessions|center\/\.claude\/projects|shared-state\/cli-remote\/cc\/.+\/projects)\//.test(file) ||
          /^shared-state\/cli-remote\/(?:grok|dsh|codex)\/[a-f0-9]{64}\/(?:[^/]+\.jsonl|meta\/[^/]+\.json)$/.test(file))
        historyBytes += info.size;
      if (file.includes("/.bun/install/cache/")) bunCacheBytes += info.size;
      if (/^center\/\.codex\/[^/]+\.sqlite(?:-wal|-shm)?$/.test(file)) codexDbBytes += info.size;
      files++;
      bytes += info.size;
      if (/(?:^|\/)(?:cli-remote-(?:pwd|bg|ps|exec|acp)-|\.cli-remote-[\da-f-]{36}\.tmp$|(?:node-id|\.(?:project|scope|recovery-key))\.[\da-f-]{36}$)/.test(file))
        temporary++;
      if (/\/daemon\.db(?:-wal|-shm)?$/.test(file)) dbBytes += info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return { bytes, files, dbBytes, temporary, pluginBytes, historyBytes, bunCacheBytes, codexDbBytes };
}

// Keep the observer separate from the measured process tree. schedstat
// describes only the daemon main thread, including time runnable off CPU.
const scheduler = existsSync("/proc/self/schedstat");
function observation(root: string, pid: number) {
  const { bavail, bsize } = statfsSync(root);
  const samplerRss = Number(readFileSync("/proc/self/status", "utf8").match(/VmRSS:\s+(\d+)/)?.[1]);
  const samplerFds = readdirSync("/proc/self/fd").length;
  const metrics = { samplerRss, samplerFds, freeBytes: bavail * bsize };
  if (!scheduler) return metrics;
  const [daemonCpuUs, daemonWaitUs] = readFileSync("/proc/" + pid + "/schedstat", "utf8")
    .trim().split(/\s+/).map(n => Math.floor(Number(n) / 1000));
  return { ...metrics, daemonCpuUs, daemonWaitUs };
}

async function run() {
  const lab = await laboratory(real, process.env.SOAK_SPOOL_BYTES ? { CLI_REMOTE_SPOOL_BYTES: String(spoolBytes) } : {});
  let models: ReturnType<typeof nativeModels> | undefined;
  let reads: ReturnType<typeof import("../test/e2e/read-counter").readCounter> | undefined;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  let opened = 0, completed = 0, cuts = 0, recovered = 0, executions = 0, cycles = 0;
  let stopping = false;
  const interrupt = new AbortController();
  const stop = () => { stopping = true; interrupt.abort(); };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  const emit = (event: string, data: object) => console.log(JSON.stringify({ event, ms: elapsed(), ...data }));
  const counts = () => ({ opened, completed, cuts, recovered, executions, cycles });
  let procRetries = 0, recordedProbes = 0;
  const seen = new Map<number, string>();
  const monitors: string[] = [];
  const role = (pid: number) => {
    for (const path of monitors) {
      if (existsSync(join(path, pid + ".worker"))) return "worker";
      if (existsSync(join(path, pid + ".helper"))) return "helper";
    }
  };
  const tree = async <T extends ReturnType<typeof cleanupState>>(read: () => T) => {
    const state = await readProcessTree(read, () => procRetries++);
    check(state.daemonRss && state.daemonFds, "daemon sample missing");
    return state;
  };
  let daemon: number | undefined;
  const sample = async (event: string) => {
    const { pid, instances, closing } = await lab.status();
    daemon ??= pid;
    check(daemon === pid, "daemon replaced");
    const replay = instances.reduce((n, i) => n + i.bytes, 0);
    const maxReplay = Math.max(0, ...instances.map(i => i.bytes));
    const baseSeq = instances.reduce((n, i) => n + i.baseSeq, 0);
    const outSeq = instances.reduce((n, i) => n + i.outSeq, 0);
    check(maxReplay <= spoolBytes && instances.every(i => i.baseSeq <= i.outSeq), "invalid replay window");
    const data = { ...await tree(() => resources(pid, seen, "/proc", role)), procRetries, ...files(lab.dir), ...observation(lab.dir, pid),
      instances: instances.length, closing, replay, maxReplay, baseSeq, outSeq };
    emit(event, { ...counts(), ...data });
    return data;
  };
  try {
    emit("start", { format: 5, utc: new Date().toISOString(), duration, workers, turns, interval, real, native, approvalMs, watchAuth, spoolBytes, scheduler });
    if (native) models = nativeModels(lab.center, watchAuth);
    const baseline = await sample("baseline");
    const lanes = Array.from({ length: workers }, (_, index) => {
      const lane = lab.worker(index);
      if (real) {
        const path = join(lane.home, "ssh-roles");
        mkdirSync(path);
        monitors.push(path);
      }
      const file = join(lane.work, "executions");
      writeFileSync(file, "");
      const counter = join(lane.home, "attempts");
      writeFileSync(counter, "");
      return { ...lane, file, writes: 0, attempts: () => statSync(counter).size };
    });
    do {
      stage = "open";
      const peers = await Promise.all(lanes.map(async (lane, index) => {
        const second = (index + cycles) % 2;
        const backend = native ? (second ? "cc" : "codex") : (second ? "dsh" : "grok");
        // Simulate a user considering a request. Keep the usual tool deadline
        // and check that the worker has made no change while permission is pending.
        const approval = approvalMs && backend !== "codex" ? { session: "", offset: -1, ms: -1, open: false } : undefined;
        // The upstream can share its initial probe with the first prompt.
        // Account for every status invocation from before opening this lane.
        const auth = watchAuth && backend === "cc" ? { seen: models!.authCount(), count: 0, first: true } : undefined;
        const peer = await lane.open(backend, approval ? async id => {
          if (!approval.open || id !== approval.session || approval.offset < 0) return false;
          const offset = approval.offset;
          approval.offset = -1;
          const start = performance.now();
          try {
            let remaining = approvalMs;
            while (remaining > 0) {
              await delayMs(Math.ceil(remaining), undefined, { signal: interrupt.signal });
              remaining = approvalMs - (performance.now() - start);
            }
            if (auth) {
              await until("status helper", () => stopping || !approval.open || (models!.authCount() > auth.seen &&
                !readdirSync(join(lane.home, "ssh-roles")).some(file => file.endsWith(".helper"))));
              if (!approval.open || stopping) return false;
              const now = models!.authCount();
              auth.count = now - auth.seen;
              auth.seen = now;
              if (auth.count < 1 || auth.count > (auth.first ? 2 : 1)) return false;
              auth.first = false;
            }
            if (!approval.open || stopping || statSync(lane.file).size !== offset) return false;
            approval.ms = Math.round(performance.now() - start);
            return true;
          } catch { return false; }
        } : backend !== "codex");
        const { sessionId, modes } = await peer.call("session/new", { cwd: lane.work, mcpServers: [] });
        if (approval) approval.session = sessionId;
        if (backend === "codex") {
          check(modes?.currentModeId === "read-only", "expected read-only Codex");
          reads = (await import("../test/e2e/read-counter")).readCounter(join(lane.work, "marker"));
        }
        opened++;
        return { peer, lane, sessionId, backend, index, approval, auth };
      }));
      // Claude's short-lived auth helper also attaches to this daemon.
      // Pin all registered project instances immediately, then wait for the
      // auxiliary channel to close before disrupting the worker transport.
      const original = (await lab.status()).instances.filter(i => i.workerId);
      const ids = new Set(lanes.map(lane => lane.connection()?.workerId));
      check(ids.size === workers && original.length === workers && new Set(original.map(i => i.workerId)).size === workers &&
        original.every(i => i.state === "running" && !!i.pid && ids.has(i.workerId)), "worker attribution");
      const checkWorkers = (current: typeof original) => check(original.every(i => current.some(j =>
        i.id === j.id && i.pid === j.pid && i.workerId === j.workerId && j.state === "running")), "instance replaced");
      await until("worker readiness", async () => {
        const { instances, closing } = await lab.status();
        checkWorkers(instances);
        check(instances.filter(i => i.workerId).length === workers, "unexpected project instance");
        return instances.length === workers && !closing;
      });
      for (let turn = 0; turn < turns; turn++) {
        stage = "disconnect and replay";
        const faults = peers.map(({ lane }) => ({ phase: "prepare", ms: elapsed(), before: lane.attempts() }));
        const results = await Promise.allSettled(peers.map(async ({ peer, lane, sessionId, backend, index, approval, auth }) => {
          const fault = faults[index]!;
          const mark = (phase: string) => { fault.phase = phase; fault.ms = elapsed(); };
          const marker = crypto.randomUUID();
          writeFileSync(join(lane.work, "marker"), marker);
          const bytes = Buffer.byteLength(lane.work + "\n");
          const offset = lane.writes * bytes;
          check(statSync(lane.file).size === offset, "unexpected late execution");
          mark(backend === "codex" ? "worker read" : "worker append");
          const probe = models?.start(backend, marker, lane.work);
          if (approval) { approval.ms = -1; approval.offset = offset; approval.open = true; }
          const reply = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe?.prompt ?? "probe" }] });
          // Attach a rejection handler even if fault injection itself fails.
          void reply.catch(() => {});
          if (backend === "codex") await until("worker read", () => reads!.count() > turn);
          else {
            try { await until("worker append", () => statSync(lane.file).size > offset); }
            finally { if (approval) approval.open = false; }
          }
          const before = fault.before = lane.attempts();
          const start = performance.now();
          cuts++;
          mark("disconnect");
          await lane.cut();
          mark("replay");
          await until("replay", () => lane.connection()?.state === "connected");
          const latency = Math.round(performance.now() - start);
          check(lane.connection()?.reconnects === turn + 1, "unexpected reconnect count");
          recovered++;
          mark("turn result");
          check((await reply).stopReason === "end_turn", "incomplete turn");
          mark("validate");
          const completionMs = Math.round(performance.now() - start), attempts = lane.attempts() - before;
          check(attempts >= 1, "missing reattach");
          if (probe) check(probe.verified(), "wrong or repeated model request");
          const first = peer.messages[0] ?? "";
          const warning = native && /warning/i.test(first) && /model/i.test(first) && !/[a-f0-9]{8}-[a-f0-9]{4}/i.test(first);
          // The pinned custom provider warns on every Codex turn. Claude
          // emits its notice only on startup. Require the original notice
          // verbatim and one unique, correctly attributed reply per turn.
          const notices = warning ? (backend === "codex" ? turn + 1 : 1) : 0;
          if (warning && backend === "codex") check(peer.messages.at(-2) === first, "unexpected model notice");
          check(peer.messages.length === turn + 1 + notices && peer.messages.at(-1) === marker, "wrong or duplicate event");
          check(peer.messageSessions.every(id => id === sessionId), "wrong event session");
          const permissions = peer.events.filter(e => e === "session/request_permission").length;
          check(permissions === (backend === "codex" ? 0 : turn + 1), "permission count");
          if (backend === "codex") {
            check(reads!.count() === turn + 1 && statSync(lane.file).size === offset, "unexpected Codex access");
          } else {
            check(statSync(lane.file).size === offset + bytes, "duplicate or misplaced command");
            lane.writes++;
          }
          executions++;
          completed++;
          if (approval) check(approval.ms >= approvalMs && approval.offset === -1, "invalid approval wait");
          if (auth) {
            recordedProbes += auth.count;
            check(recordedProbes === models!.authCount(), "late status helper");
          }
          emit("recovered", { backend, index, attempts, latency, completionMs, approvalWaitMs: approval?.ms, probes: auth?.count });
        }));
        for (const [index, result] of results.entries()) {
          if (result.status !== "rejected") continue;
          const { backend, lane } = peers[index]!;
          const { phase, ms, before } = faults[index]!;
          let state, reconnects, attempts;
          try {
            const info = lane.connection();
            if (["connected", "reconnecting"].includes(info?.state)) state = info.state;
            if (Number.isSafeInteger(info?.reconnects)) reconnects = info.reconnects;
            attempts = lane.attempts() - before;
          } catch { /* Metrics may disappear during a failed shutdown. */ }
          console.error(JSON.stringify({ event: "lane_failed", backend, index, cycle: cycles + 1, turn: turn + 1,
            phase, sinceMs: ms, observedMs: elapsed(), state, reconnects, attempts, message: reason(result.reason) }));
        }
        const failure = results.find(r => r.status === "rejected");
        if (failure) throw failure.reason;
        const current = (await lab.status()).instances;
        checkWorkers(current);
        check(current.length === workers, "unexpected extra instance");
        check(!current.some(i => existsSync(join(i.cwd, "executions"))), "center side effect");
        const active = await sample("active");
        check(!real || active.ssh === workers, "unexpected SSH count");
        if (real) check(active.sshWorker === workers && !active.sshHelper, "unexpected SSH role");
        if (stopping || elapsed() >= duration * 1000) break;
        const delay = Math.min(interval, duration * 1000 - elapsed());
        if (delay > 0) await delayMs(delay, undefined, { signal: interrupt.signal }).catch(error => { if (!stopping) throw error; });
        if (stopping) break;
      }
      stage = "close";
      const exits = await Promise.allSettled(peers.map(({ peer }) => peer.close()));
      for (const [i, status] of exits.entries()) {
        if (status.status === "rejected") {
          stage = "close " + peers[i]!.backend;
          throw status.reason;
        }
      }
      stage = "close reader";
      if (reads) {
        check(reads.count() === completed / workers - cycles * turns, "late Codex access");
        reads.close();
        reads = undefined;
      }
      stage = "child cleanup";
      await until("idle", async () => {
        const { instances, closing, pid } = await lab.status();
        const state = await tree(() => cleanupState(pid, seen));
        return !instances.length && !closing && !state.orphans && !state.zombies && state.children === baseline.children;
      });
      cycles++;
      stage = "idle sample";
      const idle = await sample("idle");
      check(idle.children === baseline.children && !idle.instances && !idle.closing, "late child or instance");
      check(!idle.ssh && !idle.replay && !idle.orphans && !idle.zombies && !idle.temporary, "incomplete cleanup");
      if (watchAuth) check(recordedProbes === models!.authCount(), "unexpected status helper at close");
      stage = "idle assertions";
      for (const lane of lanes) {
        check(readFileSync(lane.file, "utf8") === (lane.work + "\n").repeat(lane.writes), "wrong worker path");
        check(!lane.connection(), "stale connection record");
      }
      const db = new Database(join(lab.state, "daemon.db"), { readonly: true });
      try { check(!db.query("SELECT 1 FROM lines LIMIT 1").get(), "stale replay rows"); }
      finally { db.close(); }
    } while (!stopping && elapsed() < duration * 1000);
    check(!stopping && cuts === recovered && completed === executions, "incomplete run");
  } catch (error) {
    const host = pressure();
    let treeAtFailure, freeBytes;
    try {
      const { bavail, bsize } = statfsSync(lab.dir);
      freeBytes = bavail * bsize;
      if (daemon) treeAtFailure = resources(daemon, seen, "/proc", role);
    } catch { /* Preserve the original failure even during process teardown. */ }
    console.error(JSON.stringify({ event: "environment", ms: elapsed(), ...host, freeBytes, procRetries, ...treeAtFailure }));
    throw error;
  } finally {
    try { await lab.close(); }
    finally { reads?.close(); models?.close(); }
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
  check(!models || models.ok(), "unexpected model request");
  check(!existsSync(lab.dir), "temporary directory left behind");
  emit("done", { ...counts(), utc: new Date().toISOString() });
}

await run().catch(error => {
  console.error(JSON.stringify({ event: "failed", stage, message: reason(error) }));
  process.exitCode = 1;
});
