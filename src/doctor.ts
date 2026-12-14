import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import pkg from "../package.json";
import { ask } from "./daemon";
import { centerRoot, targets, target } from "./distribution/files";
import { codexPackage, verifyArchive } from "./distribution/runtime";
import { logEvent } from "./logs";
import { machine, validHost } from "./machine";
import { selfCmd } from "./platform";
import { assess, bundled, parseVersion, paseo, workerCodex, type Version } from "./compatibility";
import { localUsage, reasons, remoteUsage, reports } from "./usage/cli";
import { backends, type Backend } from "./usage/report";
import { PROTOCOL } from "./wire";
import { contact } from "./workers";

const execute = promisify(execFile);
type Result = "ok" | "warn" | "fail";
type Check = { name: string; result: Result; detail: string };

function reportedVersion(backend: Backend, output: string) {
  const prefix = { cc: "remote claude: ", codex: "remote: ", grok: "remote: Grok Build " }[backend];
  const line = output.split("\n").find(l => l.startsWith(prefix));
  return parseVersion(line?.slice(prefix.length).split(" via ")[0]);
}

// Each upstream probe owns its own shutdown and timeout. Consume its output
// privately so a diagnostic never becomes an accidental protocol dump.
async function probe(backend: Backend, host: string, info: Version): Promise<[Result, string, boolean?]> {
  const [command, ...prefix] = selfCmd();
  try {
    const { stdout } = await execute(command, [...prefix, backend, "--host", host, "--daemon", "doctor"],
      { timeout: 960000, maxBuffer: 256 * 1024 });
    info.version = reportedVersion(backend, stdout);
    if (!stdout.includes("transport: cli-remoted")) return ["fail", "daemon transport not confirmed"];
    if (backend === "codex" && process.platform === "linux" && !stdout.includes("worker sandbox: ok")) {
      return ["fail", "worker sandbox not confirmed"];
    }
    return ["ok", { cc: "Claude CLI via daemon", codex: "exec-server and worker sandbox", grok: "ACP, blocking hooks and worker MCP" }[backend], true];
  } catch (error) {
    const err = (error as { stderr?: string }).stderr ?? "";
    info.version = reportedVersion(backend, (error as { stdout?: string }).stdout ?? "") ??
      parseVersion(err.match(/(?:codex|cc) (\d+\.\d+\.\d+(?:-[\w.-]+)?): (?:worker exec-server requires|requires Claude Code)/)?.[1]);
    if (/Grok requires compatible ACP|exec-server registration failed|work environment verification failed/.test(err)) {
      return ["fail", "required remote execution capabilities not confirmed", false];
    }
    if (/bubblewrap missing/.test(err)) return ["fail", "bubblewrap missing. Reinstall the Codex runtime"];
    if (/loopback: Failed RTM_NEWADDR/i.test(err)) return ["fail", "worker sandbox blocked at loopback network setup (RTM_NEWADDR). Check AppArmor or container policy"];
    if (/AppArmor|user namespaces/i.test(err)) return ["fail", "worker sandbox blocked. Check AppArmor, user namespaces or container policy"];
    if (/worker sandbox/.test(err)) return ["fail", "worker sandbox failed. Run cli-remote codex --daemon doctor"];
    return ["fail", "run cli-remote " + backend + " --daemon doctor for details"];
  }
}

export async function doctor(args: string[]) {
  let json = false, host: string | undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--json") json = true;
    else if (arg === "--host" && !host && args.length) host = validHost(args.shift()!);
    else throw new Error("usage: cli-remote doctor [--host <host>] [--json]");
  }
  const m = machine();
  const checks: Check[] = [];
  const add = (name: string, result: Result, detail: string) => checks.push({ name, result, detail });
  if (!host && m?.role !== "center") host = process.env.CLI_REMOTE_HOST || (m?.role === "worker" ? m.host : undefined);
  const versions: Partial<Record<Backend, Version>> = {};
  const capabilities: Partial<Record<Backend, boolean>> = {};
  let online = false;
  if (host) {
    try {
      const remote = await contact(validHost(host));
      add("ssh", "ok", "center " + remote.version + " protocol " + PROTOCOL);
      online = remote.daemon !== false;
      add("daemon", remote.daemon === undefined ? "warn" : online ? "ok" : "fail",
        remote.daemon === undefined ? "older center, status unknown" : online ? "running" : "check cli-remote daemon status on center");
    } catch { add("ssh", "fail", "check SSH, center role and protocol version"); }
    if (online) for (const backend of backends) {
      const [result, detail, compatible] = await probe(backend, host, versions[backend] = {});
      capabilities[backend] = compatible;
      add(backend, result, detail);
    }
  } else if (m?.role === "center") {
    const info = await ask<{ protocol: number; version: string }>({ version: true }).catch(() => undefined);
    online = info?.protocol === PROTOCOL;
    add("daemon", online ? "ok" : "fail", online ? "running " + info!.version : "run cli-remote daemon status");
    if (online) {
      const response = await ask({ versions: "all" }, undefined, 10000).catch(() => undefined);
      if (!response?.cc) add("version probe", "warn", "center daemon did not report CLI versions. Check cli-remote daemon status");
      for (const b of backends) versions[b] = {
        version: parseVersion(response?.[b]?.version), missing: response?.[b]?.missing === true,
      };
    }
    for (const name of Object.keys(targets)) {
      const platform = target(name);
      try {
        await verifyArchive(join(centerRoot, "packages", codexPackage(platform).name), platform);
        add(name, "ok", "Codex package verified");
      } catch { add(name, "fail", "run cli-remote prefetch codex " + name); }
    }
  } else add("role", "fail", "run cli-remote init center or init worker --host <host>");
  if (online) {
    try {
      const data = host ? await remoteUsage(host, "all", true) : await localUsage("all", true);
      for (const [backend, report] of reports("all", data)) {
        if (backend === "cc" && report.status !== "available") capabilities.cc = undefined;
        if (report.status === "available") add(backend + " account", "ok", "subscription accessible");
        else add(backend + " account", report.reason === "no_quota" ? "warn" : "fail", reasons[report.reason]);
      }
    } catch { capabilities.cc = undefined; add("accounts", "fail", "could not query center accounts"); }
  }
  const upstreams = backends.map(b => assess(b, versions[b] ?? {}, capabilities[b]));
  for (const row of upstreams) {
    const level = row.status === "incompatible" ? "fail" : row.status === "untested" ? "warn" : "ok";
    add(row.backend + " version", level, (row.installed ?? "unknown") + " " + row.status +
      " (tested " + row.tested + ") " + row.reason);
  }
  const ok = checks.every(check => check.result !== "fail");
  if (json) console.log(JSON.stringify({ role: m?.role ?? "unconfigured", version: pkg.version, ok, checks, upstreams, workerCodex, bundled, paseo }));
  else for (const { name, result, detail } of checks) console.log("[" + result + "]", name, detail);
  logEvent("doctor", ok ? "ok" : "failed");
  if (!ok) process.exitCode = 1;
}
