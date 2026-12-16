import { existsSync } from "node:fs";
import { parseMode, type CodexMode } from "./codex/permissions";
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
import { backends, type Backend } from "./backends";
import { PROTOCOL } from "./wire";
import { instructionCheck } from "./instructions";
import { cached } from "./managed/catalog";
import { current } from "./managed/paths";
import { plan } from "./managed/manage";
import { contact } from "./workers";

const execute = promisify(execFile);
type Result = "ok" | "warn" | "fail";
type Check = { name: string; result: Result; detail: string };

function reportedVersion(backend: Backend, output: string) {
  const prefix = { cc: "remote claude: ", codex: "remote: ", grok: "remote: Grok Build ", dsh: "remote: DeepSeek Harness " }[backend];
  const line = output.split("\n").find(l => l.startsWith(prefix));
  return parseVersion(line?.slice(prefix.length).split(" via ")[0]);
}

// Each upstream probe owns its own shutdown and timeout. Consume its output
// privately so a diagnostic never becomes an accidental protocol dump.
async function probe(backend: Backend, host: string, info: Version, direct: boolean, checks: Check[], mode?: CodexMode): Promise<[Result, string, boolean?]> {
  const [command, ...prefix] = selfCmd();
  try {
    const flags = backend === "codex" && mode ? ["--mode", mode] : [];
    const response = await execute(command, [...prefix, backend, "--host", host, ...(direct ? [] : ["--daemon"]), ...flags, "doctor"],
      { env: direct ? { ...process.env, CLI_REMOTE_DAEMON: "off" } : process.env, timeout: 960000, maxBuffer: 256 * 1024 })
      .then(out => ({ ...out, error: undefined }), error => ({ stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? ""), error }));
    const { stdout, stderr, error } = response;
    info.version = reportedVersion(backend, stdout);
    if (backend === "codex" && !error && stdout.startsWith("worker runtime: missing")) {
      return ["warn", "worker runtime not installed, will install on first Codex use. Execution, sandbox and full access not tested"];
    }
    if (backend === "codex" && stderr.includes("worker runtime damaged")) {
      return ["fail", "worker runtime damaged. Start Codex to repair it."];
    }
    if (backend === "codex" && stdout.includes("worker full access:")) {
      const full = mode === "full-access";
      const sandbox = stdout.includes("worker sandbox: ok");
      const available = stdout.includes("worker full access: ok");
      const detail = /bubblewrap missing/.test(stderr) ? "bubblewrap missing. Reinstall the Codex runtime"
        : /RTM_NEWADDR/.test(stderr) ? "worker sandbox blocked at loopback network setup (RTM_NEWADDR). Check AppArmor or container policy"
        : /AppArmor|user namespaces/i.test(stderr) ? "worker sandbox blocked. Check AppArmor, user namespaces or container policy"
        : "worker sandbox failed. Check the Codex runtime and Linux policy";
      checks.push({ name: "codex sandbox", result: sandbox ? "ok" : full ? "warn" : "fail",
        detail: sandbox ? "worker sandbox command passed" : detail });
      checks.push({ name: "codex full access", result: available ? "ok" : full ? "fail" : "warn",
        detail: available ? "center policy allows full access and local worker command passed"
          : stdout.includes("worker full access: worker command failed") ? "worker command failed" : "center policy restricted or unavailable" });
      if (!stdout.includes("worker mode: " + (mode ?? "upstream") + "\n")) return ["fail", "worker mode not confirmed"];
      if (/Codex mode not confirmed/.test(stderr)) return ["fail", "selected Codex mode not allowed or policy unavailable"];
      if (!sandbox && !full) return ["fail", available
        ? "sandbox failed. For trusted projects only, confirm Full access in Paseo or use --full-access (no sandbox or command approvals)"
        : "sandbox unavailable"];
      if (full && !available) return ["fail", "full access unavailable"];
    } else if (backend === "codex" && !error) return ["fail", "update worker to verify Codex permissions"];
    if (error) throw error;
    if (!stdout.includes(direct ? "transport: SSH forwarding" : "transport: cli-remoted")) return ["fail", "transport not confirmed"];
    return ["ok", { cc: "Claude CLI via daemon", codex: "exec-server and " + (mode ?? "upstream") + " mode", grok: "ACP, blocking hooks and worker MCP", dsh: "account ACP, restricted profile and worker MCP" }[backend], true];
  } catch (error) {
    const err = (error as { stderr?: string }).stderr ?? "";
    info.version = reportedVersion(backend, (error as { stdout?: string }).stdout ?? "") ??
      parseVersion(err.match(/codex (\d+\.\d+\.\d+(?:-[\w.-]+)?): worker exec-server requires/)?.[1]);
    if (/(?:Grok|DSH) requires compatible ACP|exec-server registration failed|work environment verification failed/.test(err)) {
      return ["fail", "required remote execution capabilities not confirmed", false];
    }
    if (backend === "dsh" && err.includes("DSH not installed")) {
      info.missing = true;
      return ["fail", "install dsh on the center and sign in with dsh web"];
    }
    if (backend === "dsh" && err.includes("DSH profile")) return ["fail", "cannot confirm DSH account and disabled center tools", false];
    if (/bubblewrap missing/.test(err)) return ["fail", "bubblewrap missing. Reinstall the Codex runtime"];
    if (/loopback: Failed RTM_NEWADDR/i.test(err)) return ["fail", "worker sandbox blocked at loopback network setup (RTM_NEWADDR). Check AppArmor or container policy"];
    if (/AppArmor|user namespaces/i.test(err)) return ["fail", "worker sandbox blocked. Check AppArmor, user namespaces or container policy"];
    if (/worker sandbox/.test(err)) return ["fail", "worker sandbox failed. Run cli-remote codex " + (direct ? "--direct " : "--daemon ") + "doctor"];
    return ["fail", "run cli-remote " + backend + (direct ? " --direct" : " --daemon") + " doctor for details"];
  }
}

export async function doctor(args: string[]) {
  let json = false, host: string | undefined, only: Backend | undefined, direct = false, mode: CodexMode | undefined;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--json") json = true;
    else if (arg === "--host" && !host && args.length) host = validHost(args.shift()!);
    else if (arg === "--backend" && !only && backends.some(b => b === args[0])) only = args.shift() as Backend;
    else if (arg === "--codex-direct") direct = true;
    else if (arg === "--codex-mode" || arg === "--full-access") mode = parseMode(arg === "--full-access" ? "full-access" : args.shift(), mode);
    else throw new Error("usage: cli-remote doctor [--host <host>] [--backend cc|codex|grok|dsh] [--codex-direct] [--codex-mode <mode> | --full-access] [--json]");
  }
  const m = machine();
  const checks: Check[] = [];
  const add = (name: string, result: Result, detail: string) => checks.push({ name, result, detail });
  if (!host && m?.role !== "center") host = process.env.CLI_REMOTE_HOST || (m?.role === "worker" ? m.host : undefined);
  if (only && only !== "codex" && (mode || direct)) throw new Error("Codex options require the Codex backend");
  if (!host && (only || direct || mode)) throw new Error("backend selection requires a worker or --host");
  const selected = only ? [only] : backends;
  const versions: Partial<Record<Backend, Version>> = {};
  const capabilities: Partial<Record<Backend, boolean>> = {};
  let online = false, reached = false;
  if (host) {
    for (const backend of selected) checks.push(instructionCheck(process.cwd(), backend));
    try {
      const remote = await contact(validHost(host));
      reached = remote.version === pkg.version;
      if (remote.version !== pkg.version) add("worker version", "fail", "center " + remote.version + ", worker " + pkg.version + ". Run cli-remote update to sync");
      add("ssh", "ok", "center " + remote.version + " protocol " + PROTOCOL);
      online = remote.daemon !== false && reached;
      add("daemon", remote.daemon === undefined ? "warn" : online ? "ok" : "fail",
        remote.daemon === undefined ? "older center, status unknown" : online ? "running" : "check cli-remote daemon status on center");
    } catch { add("ssh", "fail", "check SSH, center role and protocol version"); }
    for (const backend of selected) {
      if (!online && !(reached && direct && backend === "codex")) continue;
      const [result, detail, compatible] = await probe(backend, host, versions[backend] = {}, direct && backend === "codex", checks, mode);
      if (!only && backend === "dsh" && versions.dsh?.missing) continue;
      capabilities[backend] = compatible;
      add(backend === "codex" && detail.startsWith("worker runtime") ? "codex runtime" : backend, result, detail);
    }
  } else if (m?.role === "center") {
    const info = await ask<{ protocol: number; version: string }>({ version: true }).catch(() => undefined);
    online = info?.protocol === PROTOCOL && info.version === pkg.version;
    add("daemon", online ? "ok" : "fail", online ? "running " + info!.version : "run cli-remote daemon status");
    if (online) {
      const response = await ask({ versions: "all" }, undefined, 10000).catch(() => undefined);
      if (!response?.cc) add("version probe", "warn", "center daemon did not report CLI versions. Check cli-remote daemon status");
      for (const b of backends) versions[b] = {
        version: parseVersion(response?.[b]?.version), publicVersion: parseVersion(response?.[b]?.publicVersion), missing: response?.[b]?.missing === true,
      };
    }
    for (const name of Object.keys(targets)) {
      const platform = target(name);
      try {
        const file = join(centerRoot, "packages", codexPackage(platform).name);
        if (!existsSync(file)) {
          add(name, "ok", "Codex package not cached, fetched on demand");
          continue;
        }
        await verifyArchive(file, platform);
        add(name, "ok", "Codex package verified");
      } catch { add(name, "fail", "run cli-remote prefetch codex " + name); }
    }
  } else add("role", "fail", "run cli-remote init center or init worker --host <host>");
  if (online) {
    try {
      const data = host ? await remoteUsage(host, only ?? "all", true) : await localUsage("all", true);
      for (const [backend, report] of reports(only ?? "all", data)) {
        if (backend === "dsh") {
          if (!only && versions.dsh?.missing) continue;
          if (report.status === "available") add("dsh account", "ok", "account balance accessible");
          else add("dsh account", report.reason === "login" ? "fail" : "warn",
            report.reason === "login" ? "sign in with dsh web on the center" : "balance unavailable");
          continue;
        }
        if (backend === "cc" && report.status !== "available") capabilities.cc = undefined;
        if (report.status === "available" && report.staleReason) add(backend + " account", "warn", "stale usage · " + reasons[report.staleReason]);
        else if (report.status === "available") add(backend + " account", "ok", "subscription accessible");
        else add(backend + " account", report.reason === "no_quota" ? "warn" : "fail", reasons[report.reason]);
      }
    } catch { capabilities.cc = undefined; add("accounts", "fail", "could not query center accounts"); }
  }
  const optionalMissing = !only && versions.dsh?.missing;
  if (optionalMissing) add("dsh", "warn", "optional DSH not installed on the center");
  const upstreams = selected.filter(b => !optionalMissing || b !== "dsh").map(b => {
    const info = versions[b] ?? {};
    const result = assess(b, info, capabilities[b]);
    if (host || m?.role !== "center") return result;
    try {
      const row = plan(b, info, cached(b));
      const source = current(b) ? "managed" : "system";
      if (row.updateAvailable || row.action === "align") {
        const op = row.updateAvailable ? "update" : "install";
        add(b + " recommendation", "warn", row.recommended + " (" + source + "). Run cli-remote cli " + op + " " + b);
      }
      if (b !== "cc" && row.action === "current" && result.status !== "incompatible") {
        result.status = "verified";
        result.reason = "matches recommended version (" + source + ")";
      }
      return { ...result, source, recommended: row.recommended, updateAvailable: row.updateAvailable };
    } catch {
      add(b + " recommendation", "warn", "check managed selection and signed catalog");
      return result;
    }
  });
  for (const row of upstreams) {
    const level = row.status === "incompatible" ? "fail" : row.status === "untested" ? "warn" : "ok";
    add(row.backend + " version", level, (row.installed ?? "unknown") + " " + row.status +
      " (tested " + row.tested + ") " + row.reason);
  }
  const ok = checks.every(check => check.result !== "fail");
  const codexMode = host && selected.includes("codex") ? mode ?? "upstream" : undefined;
  if (json) console.log(JSON.stringify({ role: m?.role ?? "unconfigured", version: pkg.version, codexMode, ok, checks, upstreams, workerCodex, bundled, paseo }));
  else for (const { name, result, detail } of checks) console.log("[" + result + "]", name, detail);
  logEvent("doctor", ok ? "ok" : "failed");
  if (!ok) process.exitCode = 1;
}
