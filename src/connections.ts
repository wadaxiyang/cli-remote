import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, unlinkSync, watch } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import pkg from "../package.json";
import { atomicWrite, mkdir } from "./distribution/files";
import { home, nodeId } from "./platform";
import { backends, type Backend } from "./backends";
import { knownCenter, validHost } from "./machine";

// One record per ACP process. Only the local adapter and its transport children
// share the key. Never store protocol frames, native session IDs or SSH argv.
const record = z.object({
  activity: z.enum(["idle", "running", "approval"]).optional(),
  reason: z.enum(["ssh", "transport", "replay", "busy", "gone", "refused", "protocol", "identity", "timeout"]).optional(),
  lastContact: z.number().int().nonnegative().optional(),
  nextAttemptAt: z.number().int().nonnegative().optional(),
  autoReview: z.object({
    since: z.number().int().nonnegative(),
    count: z.number().int().positive(),
    timeoutMs: z.number().int().nonnegative(),
    busyUntil: z.number().int().nonnegative().optional(),
  }).optional(),
  lastAutoReview: z.enum(["approved", "denied", "timedOut", "aborted"]).optional(),
  upstreamRetry: z.object({
    since: z.number().int().nonnegative(),
    retryAt: z.number().int().nonnegative().optional(),
    attempt: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    overloaded: z.boolean(),
  }).optional(),
  reconnectSince: z.number().int().nonnegative().optional(),
  pendingInputs: z.number().int().nonnegative().optional(),
  replayBytes: z.number().int().nonnegative().optional(),
  lingerMs: z.number().int().nonnegative().optional(),
  reloadPending: z.boolean().optional(),
  centerId: z.uuidv4().optional(),
  id: z.uuidv4(), backend: z.enum(backends), host: z.string(),
  workerId: z.uuidv4(), project: z.string(), version: z.string(),
  agentId: z.string().max(160).optional(), workspaceId: z.string().max(256).optional(),
  transport: z.enum(["daemon", "ssh"]), started: z.number(), changed: z.number(),
  state: z.enum(["connecting", "connected", "reconnecting", "failed", "closed"]),
  reconnects: z.number().int().nonnegative().default(0),
  attempts: z.number().int().nonnegative(), pid: z.number().int().positive(), start: z.string(),
});
type RecordData = z.infer<typeof record>;
const dir = join(home, ".local/state/cli-remote/connections");
const file = (id: string) => join(dir, id + ".json");
const read = (id: string) => record.parse(JSON.parse(readFileSync(file(id), "utf8")));
const write = (row: RecordData) => atomicWrite(file(row.id), JSON.stringify(row));
const project = () => createHash("sha256").update(realpathSync(process.cwd())).digest("hex");
function processStart(pid: number) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[0] === "Z" ? undefined : fields[19];
  } catch { return; }
}

export function beginConnection(backend: Backend, host: string, daemon: boolean) {
  delete process.env.CLI_REMOTE_LINK_ID;
  if (process.env.CLI_REMOTE_TRACK === "off") return;
  try {
    const start = processStart(process.pid);
    if (!start) return;
    const id = randomUUID(), now = Date.now();
    const row = record.parse({ id, backend, host, centerId: process.env.CLI_REMOTE_CENTER_ID, workerId: nodeId(), project: project(), version: pkg.version,
      agentId: process.env.PASEO_AGENT_ID, workspaceId: process.env.PASEO_WORKSPACE_ID,
      transport: daemon ? "daemon" : "ssh", state: "connecting", started: now, changed: now,
      attempts: 0, pid: process.pid, start });
    write(row);
    process.env.CLI_REMOTE_LINK_ID = id;
    process.once("exit", code => {
      try {
        const last = read(id);
        if (last.state === "failed") return;
        if (code) write({ ...last, autoReview: undefined, changed: Date.now(), state: "failed" });
        else unlinkSync(file(id));
      } catch { /* Already removed */ }
    });
    listConnections();
  } catch { /* Diagnostics must not interrupt an ACP session. */ }
}

export type UpstreamRetry = NonNullable<RecordData["upstreamRetry"]>;
export type ReviewMetrics = Pick<RecordData, "autoReview" | "lastAutoReview">;
type Metrics = ReviewMetrics & Pick<RecordData, "upstreamRetry" | "activity" | "lastContact" | "pendingInputs" | "replayBytes" | "lingerMs" | "reason" | "reloadPending">;
export type Activity = NonNullable<RecordData["activity"]>;

export function linkMetrics(metrics: Metrics) {
  const id = process.env.CLI_REMOTE_LINK_ID;
  if (!id || !z.uuidv4().safeParse(id).success) return;
  try {
    const row = read(id);
    if (row.state !== "failed" && row.state !== "closed" && processStart(row.pid) === row.start)
      write(record.parse({ ...row, ...metrics }));
  } catch { /* Diagnostics never interrupt a session. */ }
}

// Direct SSH has no replay buffer. Sample traffic without adding any probes.
export function directActivity(activity: () => Activity) {
  let sample: ReturnType<typeof setTimeout> | undefined;
  let lastContact: number | undefined;
  return (received: boolean) => {
    if (!process.env.CLI_REMOTE_LINK_ID) return;
    if (received) lastContact = Date.now();
    sample ??= setTimeout(() => {
      sample = undefined;
      linkMetrics({ activity: activity(), ...(lastContact ? { lastContact } : {}) });
    }, 250).unref();
  };
}

export function linkState(state: RecordData["state"], attempts = 0, reason?: RecordData["reason"], nextAttemptAt?: number) {
  const id = process.env.CLI_REMOTE_LINK_ID;
  if (!id || !z.uuidv4().safeParse(id).success) return;
  try {
    const row = read(id);
    const resumed = row.transport === "daemon" && row.state === "failed" && row.reason === "gone" && state === "connected";
    if ((row.state === "failed" && !resumed) || processStart(row.pid) !== row.start) return;
    if (state === "closed" && row.state === "reconnecting") state = "failed";
    const reconnects = row.reconnects + Number(resumed || (state === "connected" && row.state === "reconnecting"));
    const now = Date.now();
    const reconnectSince = state === "reconnecting" ? row.reconnectSince ?? now : undefined;
    write({ ...row, changed: now, state, reconnects, reconnectSince, nextAttemptAt,
      autoReview: state === "failed" || state === "closed" ? undefined : row.autoReview,
      upstreamRetry: state === "failed" || state === "closed" ? undefined : row.upstreamRetry,
      lastContact: state === "connected" ? now : row.lastContact,
      reason: state === "connected" ? undefined : reason ?? row.reason,
      attempts: state === "failed" ? row.attempts : attempts });
  } catch { /* Parent exited, or tracking unavailable */ }
}

export function listConnections(host?: string) {
  if (!existsSync(dir)) return [];
  const worker = nodeId(), scope = project();
  return readdirSync(dir).flatMap(name => {
    if (!name.endsWith(".json") || !z.uuidv4().safeParse(name.slice(0, -5)).success) return [];
    try {
      const row = read(name.slice(0, -5));
      if (row.id + ".json" !== name || row.workerId !== worker || row.project !== scope || (host && host !== row.host)) return [];
      const center = knownCenter(row.host);
      if (center && row.centerId !== center) return [];
      if (processStart(row.pid) !== row.start) {
        if (row.state !== "failed" || Date.now() - row.changed > 300_000) {
          unlinkSync(file(row.id));
          return [];
        }
      }
      const { pid, start, project, ...safe } = row;
      return [safe];
    } catch { return []; }
  }).sort((a, b) => b.started - a.started);
}

export function connections(args: string[]) {
  let host: string | undefined, json = false, follow = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--watch") follow = true;
    else if (arg === "--host" && !host && args.length) host = validHost(args.shift()!);
    else if (arg === "--json") json = true;
    else throw new Error("usage: cli-remote connections [--host <host>] [--json]");
  }
  if (follow) {
    if (!json) throw new Error("--watch requires --json");
    mkdir(dir);
    let previous = "";
    const snapshot = () => {
      const next = JSON.stringify({ connections: listConnections(host) });
      if (next !== previous) process.stdout.write(next + "\n");
      previous = next;
    };
    // Atomic renames wake readers immediately. Periodically reap dead PIDs
    // even when an agent was killed before it could emit a final transition.
    const watcher = watch(dir, (_, name) => {
      if (!name || name.endsWith(".json")) snapshot();
    });
    const timer = setInterval(snapshot, 15_000);
    const stop = () => { clearInterval(timer); watcher.close(); };
    process.once("SIGINT", stop).once("SIGTERM", stop);
    process.stdout.once("error", stop);
    snapshot();
    return;
  }
  const rows = listConnections(host);
  if (json) console.log(JSON.stringify({ connections: rows }));
  else if (!rows.length) console.log("No connections for this project.");
  else for (const row of rows) {
    const detail = [row.activity, row.reason, row.reloadPending && "reload-pending",
      row.lastContact && "last=" + new Date(row.lastContact).toISOString(),
      row.pendingInputs != null && "pending=" + row.pendingInputs,
      row.replayBytes != null && "replay=" + row.replayBytes + "B",
      "reconnects=" + row.reconnects];
    if (row.state === "connected" && row.autoReview) {
      detail.push("auto-review=" + row.autoReview.count, "waiting=" + Math.max(0, Math.floor((Date.now() - row.autoReview.since) / 1000)) + "s");
    }
    const retry = row.state === "connected" ? row.upstreamRetry : undefined;
    if (retry) detail.push(retry.overloaded ? "upstream-overloaded" : "upstream-retrying");
    const next = retry?.retryAt ?? row.nextAttemptAt;
    if (next) detail.push("retry-in=" + Math.max(0, Math.ceil((next - Date.now()) / 1000)) + "s");
    if (row.reconnectSince) {
      const elapsed = Math.max(0, Date.now() - row.reconnectSince);
      detail.push("retrying=" + Math.floor(elapsed / 1000) + "s");
      if (row.lingerMs) detail.push("retention~" + Math.max(0, Math.ceil((row.lingerMs - elapsed) / 1000)) + "s");
    }
    console.log(row.id, row.backend, row.host, row.transport, row.state, row.version, ...detail.filter(Boolean));
  }
}
