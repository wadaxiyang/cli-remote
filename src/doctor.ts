import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import pkg from "../package.json";
import { ask } from "./daemon";
import { centerRoot, targets, target } from "./distribution/files";
import { codexPackage, verifyArchive } from "./distribution/runtime";
import { logEvent } from "./logs";
import { machine, validHost } from "./machine";
import { home, selfCmd } from "./platform";
import { localUsage, reasons, remoteUsage, reports } from "./usage/cli";
import { backends, type Backend } from "./usage/report";
import { PROTOCOL } from "./wire";
import { contact } from "./workers";

const execute = promisify(execFile);
type Result = "ok" | "warn" | "fail";
type Check = { name: string; result: Result; detail: string };

async function version(backend: Backend): Promise<[Result, string]> {
  const bin = Bun.which(backend === "cc" ? "claude" : backend, { PATH: join(home, ".local/bin") + ":" + process.env.PATH });
  if (!bin) return ["fail", "CLI not found on center"];
  try {
    const { stdout } = await execute(bin, ["--version"], { cwd: home, timeout: 10000, maxBuffer: 16384 });
    const v = stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
    if (!v) return ["warn", "cannot identify CLI version"];
    if (backend === "codex" && v !== pkg.dependencies["@openai/codex"]) return ["fail", v + " (expected " + pkg.dependencies["@openai/codex"] + ")"];
    if (backend === "cc" && Bun.semver.order(v, "2.1.248") < 0) return ["fail", v + " (requires 2.1.248+)"];
    return ["ok", v];
  } catch { return ["fail", "CLI version check failed"]; }
}

// Each upstream probe owns its own shutdown and timeout. Consume its output
// privately so a diagnostic never becomes an accidental protocol dump.
async function probe(backend: Backend, host: string): Promise<[Result, string]> {
  const [command, ...prefix] = selfCmd();
  try {
    const { stdout } = await execute(command, [...prefix, backend, "--host", host, "--daemon", "doctor"],
      { timeout: 960000, maxBuffer: 256 * 1024 });
    if (!stdout.includes("transport: cli-remoted")) return ["fail", "daemon transport not confirmed"];
    if (backend === "codex" && process.platform === "linux" && !stdout.includes("worker sandbox: ok")) {
      return ["fail", "worker sandbox not confirmed"];
    }
    return ["ok", { cc: "Claude CLI via daemon", codex: "exec-server and worker sandbox", grok: "ACP and worker MCP" }[backend]];
  } catch (error) {
    const err = (error as { stderr?: string }).stderr ?? "";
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
  let online = false;
  if (host) {
    try {
      const remote = await contact(validHost(host));
      add("ssh", "ok", "center " + remote.version + " protocol " + PROTOCOL);
      online = remote.daemon !== false;
      add("daemon", remote.daemon === undefined ? "warn" : online ? "ok" : "fail",
        remote.daemon === undefined ? "older center, status unknown" : online ? "running" : "check cli-remote daemon status on center");
    } catch { add("ssh", "fail", "check SSH, center role and protocol version"); }
    if (online) for (const backend of backends) add(backend, ...await probe(backend, host));
  } else if (m?.role === "center") {
    const info = await ask<{ protocol: number; version: string }>({ version: true }).catch(() => undefined);
    online = info?.protocol === PROTOCOL;
    add("daemon", online ? "ok" : "fail", online ? "running " + info!.version : "run cli-remote daemon status");
    for (const backend of backends) add(backend, ...await version(backend));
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
        if (report.status === "available") add(backend + " account", "ok", "subscription accessible");
        else add(backend + " account", report.reason === "no_quota" ? "warn" : "fail", reasons[report.reason]);
      }
    } catch { add("accounts", "fail", "could not query center accounts"); }
  }
  const ok = checks.every(check => check.result !== "fail");
  if (json) console.log(JSON.stringify({ role: m?.role ?? "unconfigured", version: pkg.version, ok, checks }));
  else for (const { name, result, detail } of checks) console.log("[" + result + "]", name, detail);
  logEvent("doctor", ok ? "ok" : "failed");
  if (!ok) process.exitCode = 1;
}
