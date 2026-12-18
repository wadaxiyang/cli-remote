import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { ask } from "./daemon";
import { dataRoot, fromCenter, mkdir } from "./distribution/files";
import { clearWorker, machine, knownCenter, rememberCenter, verifyCenter } from "./machine";
import { boundWorker, centerIdentity, encodeWorker, forgetWorker, listWorkers, localName, nodeId, type Worker } from "./registry";
import { PROTOCOL, type InstanceInfo } from "./wire";

type Identity = ReturnType<typeof centerIdentity.parse>;

export async function checkCenter(host: string, args: string[] = [], cc = false): Promise<Identity> {
  mkdir(dataRoot);
  const tmp = mkdtempSync(join(dataRoot, ".check-")), file = join(tmp, "center");
  try {
    await fromCenter(host, ["identity", ...args], file, 4096, cc);
    const remote = centerIdentity.safeParse(JSON.parse(readFileSync(file, "utf8"))).data;
    if (remote?.protocol !== PROTOCOL) {
      throw new Error("run cli-remote init center on " + host + " using a compatible version");
    }
    return remote;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export async function contact(host: string, worker: Worker | undefined = boundWorker(host),
  { bind = false, cc = false, expected }: { bind?: boolean; cc?: boolean; expected?: string } = {}) {
  const previous = expected ?? (bind ? undefined : knownCenter(host));
  const remote = await checkCenter(host, worker ? ["register", encodeWorker(worker), ...(previous ? [previous] : [])] : [], cc);
  if (expected && expected !== remote.centerId) throw new Error("center identity changed during setup");
  if (!bind && previous) verifyCenter(host, remote.centerId);
  return remote;
}

export async function sessionCenter(host: string, cc: boolean) {
  const remote = await contact(host, undefined, { cc });
  const id = verifyCenter(host, remote.centerId);
  if (remote.version !== pkg.version) throw new Error("worker and center versions differ. Run cli-remote update");
  if (cc && remote.ccRuntime) {
    if (remote.ccRuntime === "unavailable") throw new Error("Claude runtime unavailable. Check Linux runtime configuration and restart cli-remoted after configuration changes");
    if (!(await import("./claude/ssh")).daemonEnabled()) throw new Error("external Claude requires cli-remoted");
    process.env.CLI_REMOTE_CC_RUNTIME = remote.ccRuntime;
  }
  if (!knownCenter(host)) rememberCenter(host, id);
  return id;
}

export async function unregister(host: string, exceptCenter?: string) {
  try {
    await checkCenter(host, ["forget", nodeId(), ...(exceptCenter ? [exceptCenter] : [])]);
  } catch {
    console.error("cli-remote: could not remove the old registration. Use cli-remote workers remove on the old center.");
  }
}

export async function unbind() {
  const m = machine();
  if (m?.role !== "worker") throw new Error("unbind requires a worker");
  clearWorker();
  await unregister(m.host);
  console.log("unbound from", m.host);
}

async function inventory() {
  const status = await ask<{ instances: InstanceInfo[]; reloadPending?: boolean; queries?: number; closing?: number }>({ status: true }).catch(() => undefined);
  const workers = listWorkers().map(row => {
    const instances = status?.instances.filter(i => i.workerId === row.id);
    return {
      ...row,
      active: instances?.filter(i => i.state === "running").length ?? null,
      detached: instances?.filter(i => i.state === "detached").length ?? null,
    };
  });
  return { daemon: !!status, workers, reloadPending: status?.reloadPending,
    blockers: status?.reloadPending ? { instances: status.instances.length, queries: status.queries, closing: status.closing } : undefined };
}

function table({ daemon, workers, blockers }: Awaited<ReturnType<typeof inventory>>) {
  console.log("daemon:", daemon ? "running" : "unavailable");
  if (blockers) console.log("reload pending: instances=" + blockers.instances, "queries=" + blockers.queries, "closing=" + blockers.closing);
  console.log("workers:", workers.length, "registered");
  if (!workers.length) return;
  const rows = [
    ["ID", "WORKER", "ARCH", "VERSION", "ACTIVE", "DETACHED", "LAST CONTACT (UTC)"],
    ...workers.map(w => [w.id, w.hostname, w.arch, w.version, String(w.active ?? "?"), String(w.detached ?? "?"),
      w.lastSeen.slice(0, 19).replace("T", " ")]),
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
  for (const row of rows) console.log(row.map((s, i) => s.padEnd(widths[i])).join("  ").trimEnd());
}

export async function workers(args: string[]) {
  if (machine()?.role !== "center") throw new Error("workers requires a center");
  if (args.length === 2 && args[0] === "remove") {
    const match = listWorkers().find(row => row.id === args[1]);
    if (!match) throw new Error("worker not found. Use the full ID from cli-remote workers");
    forgetWorker(match.id);
    console.log("removed registration:", match.id, "(SSH access unchanged)");
  } else if (!args.length) table(await inventory());
  else if (args.length === 1 && args[0] === "--json") console.log(JSON.stringify(await inventory()));
  else throw new Error("usage: cli-remote workers [--json | remove <id>]");
}

export async function printStatus(json = false, host?: string, known?: Identity) {
  const m = machine();
  const local = {
    role: m?.role ?? "unconfigured", version: pkg.version, hostname: localName(),
    host: m?.role === "worker" ? m.host : undefined,
    workerId: m?.role === "worker" ? nodeId() : undefined,
  };
  // Paseo reads local JSON before deciding which SSH target to check.
  const target = host ?? (json ? undefined : local.host);
  const remote = known ?? (target ? await contact(target).catch(err => {
    if (json) throw err;
    return undefined;
  }) : undefined);
  const center = m?.role === "center" ? await inventory() : undefined;
  const localCenterId = m?.role === "worker" ? knownCenter(m.host) : undefined;
  if (json) {
    const { buildId } = await import("./distribution/release");
    console.log(JSON.stringify({ ...local, ...center, features: ["connections", "backend-doctor", "codex-mode", "grok-catalog", "cc-catalog"], buildId: buildId || undefined, centerVersion: remote?.version,
      centerId: remote ? remote.centerId : localCenterId, centerHostname: remote?.hostname, centerDaemon: remote?.daemon }));
    return;
  }
  console.log("role:", local.role);
  console.log("hostname:", local.hostname);
  console.log("version:", local.version);
  if (center) table(center);
  if (m?.role === "worker") {
    console.log("worker ID:", local.workerId);
    console.log("center:", m.host);
    if (localCenterId) console.log("center ID:", localCenterId);
    console.log("connection:", remote ? "connected" : "unavailable");
    if (remote) {
      if (remote.hostname) console.log("center hostname:", remote.hostname);
      console.log("center version:", remote.version);
      console.log("center daemon:", remote.daemon === undefined ? "unknown" : remote.daemon ? "running" : "unavailable");
    }
    const links = (await import("./connections")).listConnections(m.host);
    if (links.length) console.log("project connections:", links.length, "(cli-remote connections)");
    console.log("Codex runtime:", m.lazy ? "on demand" : "sync on update");
  }
}
