import { existsSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { atomicWrite } from "./distribution/files";
import { clearCenter, machine } from "./machine";
import { home, selfCmd } from "./platform";
import { isolationConfigured, runtimeIdentity, isolatedRuntime } from "./claude/runtime";
import { PROTOCOL, quote, readLine, type InstanceInfo } from "./wire";

const USAGE = "Usage: cli-remote daemon <install|uninstall|status|kill <id>|stop>";
const WRAPPER = join(home, ".local/bin/cli-remoted");
const UNIT = join(home, ".config/systemd/user/cli-remoted.service");
const ctl = (...args: string[]) => Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;
const wantSystemd = () =>
  process.platform === "linux" && !Bun.env.CLI_REMOTE_NO_SYSTEMD && home === userInfo().homedir;
const systemdAvailable = () =>
  wantSystemd() && Boolean(Bun.which("systemctl")) &&
  Bun.spawnSync(["systemctl", "--user", "show-environment"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

export async function writeLauncher(options = { replace: true }) {
  if (!options.replace && existsSync(WRAPPER)) return;
  // An updateable launcher has no fixed version. Let the probe query
  // the currently selected release instead of caching the install version.
  const { canUpdate } = await import("./distribution/release");
  const header = canUpdate ? "cli-remote launcher" : `cli-remoted ${pkg.version} protocol=${PROTOCOL}`;
  atomicWrite(WRAPPER, `#!/bin/sh\n# ${header}\nexec ${selfCmd().map(quote).join(" ")} daemon "$@"\n`, 0o755);
}

/** Handles `cli-remote daemon <subcommand>` and `cli-remoted <subcommand>`. */
export async function runDaemonCli(argv: string[]): Promise<number> {
  const [sub, arg] = argv;
  if (!sub || sub === "-h" || sub === "--help") { console.log(USAGE); return 0; }
  if (sub === "cc-auth") {
    const runtime = isolatedRuntime();
    if (!runtime || arg !== "auth" || !["login", "status"].includes(argv[2]!) || argv.length !== 3) {
      throw new Error("external Claude maintenance supports auth login or auth status only");
    }
    const { ask } = await import("./daemon");
    const ready = await ask<{ ccRuntime?: string }>({ version: true }).catch(() => undefined);
    if (ready?.ccRuntime !== runtime.id) throw new Error("Claude Linux runtime not verified by cli-remoted");
    return Bun.spawn([runtime.binary, ...argv.slice(1)], { cwd: runtime.env.HOME, env: runtime.env, stdio: ["inherit", "inherit", "inherit"] }).exited;
  }
  if (sub === "version") {
    console.log(`${pkg.version} (protocol ${PROTOCOL})`);
    if (arg === "--cc") {
      const { ask } = await import("./daemon");
      const result = await ask({ versions: "cc" }, undefined, 2500).catch(() => undefined);
      if (result?.cc?.version) console.log(result.cc.version);
    }
    return 0;
  }

  if (sub === "identity") {
    const role = machine()?.role ?? "unconfigured";
    const { localName, nodeId, decodeWorker, registerWorker, forgetWorker } = await import("./registry");
    const centerId = role === "center" ? nodeId() : undefined;
    const inspect = arg === "inspect" && argv.length === 2;
    if (role === "center" && arg && !inspect) {
      if (arg === "register" && (argv.length === 3 || argv.length === 4)) {
        if (argv[3] && argv[3] !== centerId) throw new Error("center identity changed. Verify SSH and rebind explicitly");
        registerWorker(decodeWorker(argv[2]));
      }
      else if (arg === "forget" && (argv.length === 3 || argv.length === 4)) {
        // Rebinding to a different SSH alias of this center keeps the new registration.
        if (centerId !== argv[3]) forgetWorker(argv[2]);
      } else throw new Error("invalid identity request");
    }
    const { ask } = await import("./daemon");
    const server = role === "center" ? await ask<{ protocol: number; ccRuntime?: string }>({ version: true }).catch(() => undefined) : undefined;
    const daemon = server?.protocol === PROTOCOL;
    const current = role === "center" ? runtimeIdentity() : undefined;
    const ccRuntime = current === server?.ccRuntime ? current : "unavailable";
    const versions = daemon && inspect ? await ask({ versions: "all" }, undefined, 10000).catch(() => undefined) : undefined;
    console.log(JSON.stringify({ role, versions, ccRuntime, protocol: PROTOCOL, version: pkg.version, hostname: localName(), centerId, daemon }));
    return 0;
  }
  if (sub === "cc-catalog" || sub === "grok-catalog") {
    if (machine()?.role !== "center") throw new Error("run cli-remote init center first");
    const { localCatalog } = await import("./catalog/models");
    const cc = sub === "cc-catalog";
    const input = cc ? await new Promise<string>((resolve, reject) => {
      readLine(process.stdin, line => {
        process.stdin.pause();
        line ? resolve(line) : reject(new Error("missing Claude catalog scope"));
      });
    }) : undefined;
    const scope = input ? JSON.parse(input) ?? undefined : undefined;
    console.log(JSON.stringify(await localCatalog(cc ? "cc" : "grok", arg === "refresh", scope)));
    return 0;
  }
  if (sub === "usage") {
    if (machine()?.role !== "center") throw new Error("run cli-remote init center first");
    if (arg !== "cc" && arg !== "codex" && arg !== "grok" && arg !== "dsh" && arg !== "all") return 1;
    if (argv[3]) {
      const { decodeWorker, registerWorker } = await import("./registry");
      registerWorker(decodeWorker(argv[3]));
    }
    console.log(JSON.stringify(await (await import("./usage/cli")).localUsage(arg, argv[2] === "refresh")));
    return 0;
  }
  if (sub === "runtime") { await (await import("./distribution/runtime")).serveRuntime(argv.slice(1)); return 0; }
  if (sub === "codex-relay" || sub === "grok-relay" || sub === "dsh-relay") {
    await (await import("./relay")).serveRelay(sub === "codex-relay" ? "codex" : sub === "dsh-relay" ? "dsh" : "grok");
    return 0;
  }

  const { ask, door, serve, startDaemon, waitDaemon, SHUTDOWN_MS } = await import("./daemon");
  const stopDaemon = async (): Promise<boolean> => {
    let pid: number | undefined;
    try { pid = (await ask<{ pid?: number }>({ stop: true })).pid; } catch { return false; }
    for (const deadline = Date.now() + SHUTDOWN_MS + 500; pid && Date.now() < deadline;) {
      try { process.kill(pid, 0); await Bun.sleep(25); } catch { break; }
    }
    return true;
  };
  const tryAsk = async <T>(req: Parameters<typeof ask>[0], log = console.error): Promise<T | undefined> => {
    try { return await ask<T>(req); } catch { log("daemon: not running"); return undefined; }
  };

  if (sub === "codex-recovery" && argv.length === 1) {
    if (machine()?.role !== "center") throw new Error("Not a center");
    const { inputLine, recoveryRequest, recoveryReply } = await import("./codex/recovery");
    let raw: unknown;
    try { raw = JSON.parse(await inputLine()); } catch { throw new Error("Invalid recovery request"); }
    const request = recoveryRequest.safeParse(raw);
    if (!request.success) throw new Error("Invalid recovery request");
    const result = await ask({ codexRecovery: request.data }, undefined, 6000);
    console.log(JSON.stringify(recoveryReply.parse(result)));
    return 0;
  }
  if (sub === "serve") { await serve(); return 0; }
  if (sub === "attach") { await door(); return 0; }
  if (sub === "stop") { console.log((await stopDaemon()) ? "stopped" : "daemon: not running"); return 0; }
  if (sub === "install") {
    if (wantSystemd() && !Bun.which("systemctl")) {
      console.error("cli-remote: systemctl not found in PATH; systemd is required on Linux (set CLI_REMOTE_NO_SYSTEMD=1 to run a background daemon)");
      return 1;
    }
    await writeLauncher();
    let label = "background daemon";
    if (systemdAvailable()) {
      atomicWrite(UNIT, `[Unit]\nDescription=cli-remote daemon\n\n[Service]\nExecStart=${WRAPPER} serve\nRestart=on-failure\nRestartSec=2\n\n[Install]\nWantedBy=default.target\n`);
      ctl("daemon-reload");
      const code = ctl("enable", "cli-remoted.service") || ctl("restart", "cli-remoted.service");
      if (code !== 0) return code;
      Bun.spawnSync(["loginctl", "enable-linger", userInfo().username], { stdout: "ignore", stderr: "ignore" });
      label = "systemd user service";
    } else await stopDaemon().then(() => startDaemon());
    // Namespace and vendor startup probes can outlast the ordinary 5s deadline.
    await waitDaemon(undefined, isolationConfigured() ? 15000 : 5000);
    console.log(`installed cli-remoted (${label})`);
    return 0;
  }
  if (sub === "uninstall") {
    if (existsSync(UNIT) && systemdAvailable()) {
      ctl("disable", "--now", "cli-remoted.service");
      rmSync(UNIT, { force: true });
      ctl("daemon-reload");
    } else await stopDaemon();
    rmSync(WRAPPER, { force: true });
    clearCenter();
    console.log("uninstalled cli-remoted");
    return 0;
  }
  if (sub === "status") {
    const s = await tryAsk<{ version: string; protocol: number; pid: number; instances: InstanceInfo[]; reloadPending?: boolean; queries?: number; closing?: number; lingerMs?: number }>({ status: true }, console.log);
    if (!s) return 1;
    console.log(`daemon: v${s.version} (protocol ${s.protocol}, pid ${s.pid}), ${s.instances.length} instance(s)`);
    if (s.reloadPending) console.log("reload pending: instances=" + s.instances.length, "queries=" + (s.queries ?? 0), "closing=" + (s.closing ?? 0));
    for (const i of s.instances) {
      const ttl = i.detachedAt && s.lingerMs ? " retention=" + Math.max(0, Math.ceil((i.detachedAt + s.lingerMs - Date.now()) / 1000)) + "s" : "";
      console.log(`  ${i.id}  ${i.state}  ${i.activity ?? "unknown"}${ttl}  pid=${i.pid ?? "-"}  lines=${i.baseSeq}..${i.outSeq}  bytes=${i.bytes}  ${i.cwd}`);
    }
    return 0;
  }
  if (sub === "kill") {
    if (!arg) { console.error("usage: cli-remote daemon kill <id>"); return 1; }
    const res = await tryAsk<{ gone?: boolean }>({ kill: arg });
    if (!res) return 1;
    if (res.gone) { console.error(`not found: ${arg}`); return 1; }
    console.log(`killed ${arg}`);
    return 0;
  }
  console.error(`unknown daemon command: ${sub}\n${USAGE}`);
  return 1;
}
