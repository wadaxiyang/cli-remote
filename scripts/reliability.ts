// Linux-only soak. Emit aggregate JSONL on stdout, never raw ACP/SSH traffic.
import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delayMs } from "node:timers/promises";
import { DEFAULT_SPOOL_BYTES } from "../src/wire";
import { laboratory } from "../test/e2e/reliability";
import { nativeModels } from "../test/e2e/native-models";
import { until } from "../test/e2e/transport";
import { readProcessTree } from "./reliability-proc";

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

// Track only descendants we have observed. A surviving PID after reparenting
// counts only when its kernel start time still matches. Never signal by PID.
const seen = new Map<number, string>();
function resources(daemon: number) {
  let rss = 0, fds = 0, ssh = 0, children = 0, orphans = 0, zombies = 0, daemonRss = 0, daemonFds = 0;
  const current = new Set<number>();
  function sample(pid: number, orphan = false) {
    if (current.has(pid)) return;
    const path = "/proc/" + pid;
    try {
      const stat = readFileSync(path + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (orphan && seen.get(pid) !== fields[19]) return;
      current.add(pid);
      seen.set(pid, fields[19]!);
      if (pid !== process.pid) {
        children++;
        if (orphan) orphans++;
        if (fields[0] === "Z") zombies++;
        if (stat.startsWith(pid + " (ssh) ")) ssh++;
        const kb = Number(readFileSync(path + "/status", "utf8").match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
        const count = readdirSync(path + "/fd").length;
        if (pid === daemon) { daemonRss = kb; daemonFds = count; }
        fds += count;
        rss += kb;
      }
      for (const thread of readdirSync(path + "/task")) {
        const file = path + "/task/" + thread + "/children";
        const list = readFileSync(file, "utf8").trim();
        if (list) for (const child of list.split(/\s+/)) sample(Number(child));
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!)) throw error;
    }
  }
  sample(process.pid);
  for (const pid of seen.keys()) {
    if (!current.has(pid)) sample(pid, true);
    if (!current.has(pid)) seen.delete(pid);
  }
  check(daemonRss && daemonFds, "daemon sample missing");
  return { daemonRss, daemonFds, rss, fds, children, ssh, orphans, zombies };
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
  let procRetries = 0;
  const tree = (pid: number) => readProcessTree(() => resources(pid), () => procRetries++);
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
    const data = { ...await tree(pid), procRetries, ...files(lab.dir), ...observation(lab.dir, pid),
      instances: instances.length, closing, replay, maxReplay, baseSeq, outSeq };
    emit(event, { ...counts(), ...data });
    return data;
  };
  try {
    emit("start", { format: 5, utc: new Date().toISOString(), duration, workers, turns, interval, real, native, spoolBytes, scheduler });
    if (native) models = nativeModels(lab.center);
    const baseline = await sample("baseline");
    const lanes = Array.from({ length: workers }, (_, index) => {
      const lane = lab.worker(index);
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
        const peer = await lane.open(backend, backend !== "codex");
        const { sessionId, modes } = await peer.call("session/new", { cwd: lane.work, mcpServers: [] });
        if (backend === "codex") {
          check(modes?.currentModeId === "read-only", "expected read-only Codex");
          reads = (await import("../test/e2e/read-counter")).readCounter(join(lane.work, "marker"));
        }
        opened++;
        return { peer, lane, sessionId, backend, index };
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
        const results = await Promise.allSettled(peers.map(async ({ peer, lane, sessionId, backend, index }) => {
          const fault = faults[index]!;
          const mark = (phase: string) => { fault.phase = phase; fault.ms = elapsed(); };
          const marker = crypto.randomUUID();
          writeFileSync(join(lane.work, "marker"), marker);
          const bytes = Buffer.byteLength(lane.work + "\n");
          const offset = lane.writes * bytes;
          check(statSync(lane.file).size === offset, "unexpected late execution");
          mark(backend === "codex" ? "worker read" : "worker append");
          const probe = models?.start(backend, marker, lane.work);
          const reply = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe?.prompt ?? "probe" }] });
          // Attach a rejection handler even if fault injection itself fails.
          void reply.catch(() => {});
          if (backend === "codex") await until("worker read", () => reads!.count() > turn);
          else await until("worker append", () => statSync(lane.file).size > offset);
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
          emit("recovered", { backend, index, attempts, latency, completionMs });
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
        const state = await tree(pid);
        return !instances.length && !closing && !state.orphans && !state.zombies && state.children === baseline.children;
      });
      cycles++;
      stage = "idle sample";
      const idle = await sample("idle");
      check(!idle.ssh && !idle.replay && !idle.orphans && !idle.zombies && !idle.temporary, "incomplete cleanup");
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
