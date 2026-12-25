#!/usr/bin/env -S bun --no-env-file
import { autoReviewTimeout, parseMode, type CodexMode } from "./codex/permissions";
import { category, logEvent, logs } from "./logs";
import { join } from "node:path";
import pkg from "../package.json";
import { home, standalone } from "./platform";
import { machine, validHost } from "./machine";

const usage = `Usage: cli-remote  (interactive home)
       cli-remote init  (interactive terminal)
       cli-remote init center
       cli-remote init worker --host <host> [--lazy]
       cli-remote status [--json [--host <host>]]
       cli-remote doctor [--host <host>] [--backend cc|codex|grok|dsh] [--codex-direct] [--codex-mode <mode> | --full-access] [--json]
       cli-remote sessions [--host <host>] [--backend cc|codex|grok|dsh] [--all] [--json]
       cli-remote connections [--host <host>] [--json [--watch]]
       cli-remote logs [--lines <1..1000>] [--json]
       cli-remote runtime install cc [--system [--apparmor]]
       cli-remote runtime init cc [--system-version X.Y.Z] [--launcher /path] [--privacy selective|standard|strict] [--rebind]
       cli-remote runtime status cc [--json]
       cli-remote runtime check cc [--json] [--network [--ip-url https://host/path --expect-ip IP]]
       cli-remote runtime disable cc --yes
       cli-remote cli list [--json]
       cli-remote cli check [cc|codex|grok|dsh] [--json] [--from <directory>]
       cli-remote cli install <backend> [--yes] [--from <directory>]
       cli-remote cli update <backend|--all> [--yes] [--from <directory>]
       cli-remote cli rollback <backend> [--yes]
       cli-remote cleanup [--apply] [--json]
       cli-remote web passwd  (interactive center terminal)
       cli-remote workers [--json | remove <id>]
       cli-remote unbind
       cli-remote models cc [--host <host>] [--global] [--json] [--refresh]
       cli-remote models grok [--host <host>] [--json] [--refresh]
       cli-remote usage [cc|codex|grok|dsh] [--host <host>] [--json] [--refresh]
       cli-remote dsh [--host <host>] [--daemon] [--mode <mode>] [doctor]
       cli-remote grok [--host <host>] [--daemon] [--mode <mode>] [doctor]
       cli-remote codex recovery <session-id> [--host <host>] [--release] [--json]
       cli-remote codex [--host <host>] [--daemon | --direct] [--mode <mode> | --full-access] [doctor]
       cli-remote cc [--host <host>] [--daemon] [--mode <mode>] [doctor]
       cli-remote cc [--host <host>] --cli <claude arguments...>
       cli-remote update [--from <directory|https-url> | --rollback]
       cli-remote update --host <host>  (worker only, does not change the binding)
       cli-remote prefetch <release|codex> <linux-x64|linux-arm64>
       cli-remote daemon <install|uninstall|status|kill <id>|stop>

Run from the project directory. Default transport: ACP over stdio.
"claude" is an alias for "cc". Claude ACP and doctor require cli-remoted by default.
Set CLI_REMOTE_DAEMON=off for direct SSH diagnostics. cc --cli uses direct SSH.
The isolated Linux runtime requires the daemon and limits --cli to auth login or auth status.
Grok and DSH require cli-remoted. Codex defaults to cli-remoted. Use codex --direct for SSH diagnostics.
Grok and DSH modes: auto (default), manual, accept-edits, full-access. Restored sessions use their saved mode or auto.
Claude modes: default, acceptEdits, plan, auto, bypassPermissions.
Codex modes: read-only, workspace-write, agent (auto review), full-access.
CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS sets the auto review deadline (default 600000, 0 disables the deadline).
--full-access disables the Codex sandbox and command approvals for this invocation.
Host: --host, CLI_REMOTE_HOST, configured worker center, or ~/.config/cli-remote/host.
Set CLI_REMOTE_DOWNLOAD=ssh to skip public worker downloads.
Set CLI_REMOTE_SSH to override ssh (e.g. "ssh -p 2222").
Claude also accepts CC_REMOTE_HOST, CC_REMOTE_SSH and ~/.config/cc-remote/host.`;

function fail(message: string): never {
  console.error("cli-remote:", message);
  process.exit(1);
}

async function host(flag: string | undefined, cc: boolean) {
  let target = flag ?? process.env.CLI_REMOTE_HOST ?? (cc ? process.env.CC_REMOTE_HOST : undefined);
  if (target == null) {
    const current = machine();
    if (current?.role === "worker") target = current.host;
  }
  for (const name of cc ? ["cli-remote", "cc-remote"] : ["cli-remote"]) {
    if (target != null) break;
    const file = Bun.file(join(home, ".config", name, "host"));
    if (await file.exists()) target = (await file.text()).trim();
  }
  if (!target) fail("missing SSH host. See --help");
  return validHost(target);
}

async function main(args: string[]) {
  if (!args.includes("--codex-acp") && !args.includes("--serve") && !args.includes("--app-server") && !args.includes("--helper")) delete process.env.CLI_REMOTE_CENTER_ID;
  if (!args.includes("--serve") && !args.includes("--helper")) delete process.env.CLI_REMOTE_CC_RUNTIME;
  const selected = args[0] === "--selected";
  if (selected) args.shift();
  const backend = args.shift();
  if (backend === "--cc-catalog-acp" && process.env.CLAUDE_CODE_EXECUTABLE) {
    return (await import("./claude/catalog")).serveCatalog();
  }
  if (backend === "--build-id") return console.log((await import("./distribution/release")).buildId);
  if (standalone) {
    const release = await import("./distribution/release");
    if (selected) {
      release.takeSelection();
      if (backend === "daemon" && args[0] === "serve") {
        await release.upgradeCenterLauncher().catch(() => logEvent("update", "failed"));
      }
    } else await release.dispatchLocal(process.argv.slice(2));
  }
  if (backend === undefined && process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY) {
    if (process.env.TERM === "dumb") return console.log(usage);
    return (await import("./tui")).homeScreen();
  }
  if (backend === "prepare-center" && selected && machine()?.role !== "worker") {
    // Pre-0.1.8 launchers invoke this hook before activation. Worker packages are lazy.
    return;
  }
  if (["doctor", "logs", "cleanup", "connections", "sessions"].includes(backend!) && args.length === 1 && ["--help", "-h"].includes(args[0])) {
    return console.log(usage);
  }
  if (backend === "doctor") return (await import("./doctor")).doctor(args);
  if (backend === "codex" && args[0] === "recovery") {
    const current = machine();
    if (standalone && !selected && current?.role === "worker")
      await (await import("./distribution/release")).selectCachedWorker(current.host);
    if (args.includes("--help") || args.includes("-h")) return console.log(usage);
    return (await import("./codex/recovery")).recoveryCommand(args.slice(1));
  }
  if (backend === "sessions") return (await import("./history")).listHistory(args, host);
  if (backend === "connections") return (await import("./connections")).connections(args);
  if (backend === "logs") return logs(args);
  if (backend === "runtime") return (await import("./claude/runtime-cli")).runtimeCommand(args);
  if (backend === "cli") return (await import("./managed/manage")).manage(args);
  if (backend === "cleanup") return (await import("./cleanup")).cleanup(args);
  if (backend === "init") return (await import("./distribution/setup")).init(args, selected);
  if (backend === "web") return (await import("./web")).webCommand(args);
  if (backend === "workers") return (await import("./workers")).workers(args);
  if (backend === "unbind" && !args.length) return (await import("./workers")).unbind();
  if (backend === "status" && !args.length) return (await import("./workers")).printStatus();
  if (backend === "status" && args[0] === "--json" &&
      (args.length === 1 || (args.length === 3 && args[1] === "--host"))) {
    return (await import("./workers")).printStatus(true, args.length === 3 ? validHost(args[2]!) : undefined);
  }
  if (backend === "models") {
    if (args.includes("--help") || args.includes("-h")) return console.log(usage);
    return (await import("./catalog/models")).printCatalog(args, host);
  }
  if (backend === "usage") {
    if (args.includes("--help") || args.includes("-h")) return console.log(usage);
    return (await import("./usage/cli")).printUsage(args, host);
  }
  if (backend === "update") {
    const current = machine();
    if (args[0] === "--host") {
      if (current?.role !== "worker" || args.length !== 2) fail("run cli-remote init worker --host <host> first");
      return (await import("./distribution/setup")).syncWorker({ ...current, host: validHost(args[1]!) }, selected);
    }
    if (current?.role === "worker") {
      if (args.length) fail("workers follow the center. Use --from or --rollback on the center.");
      return (await import("./distribution/setup")).syncWorker(current, selected);
    }
    return (await import("./distribution/release")).update(args);
  }
  if (backend === "prefetch" && machine()?.role === "worker") fail("prefetch runs on the center. Use cli-remote update.");
  if (backend === "--codex-acp" && process.env.CODEX_PATH) {
    await import("@agentclientprotocol/codex-acp");
    return;
  }
  if (backend === "--help" || backend === "-h") return console.log(usage);
  if (backend === "--version" || backend === "-v") return console.log(pkg.version);
  if (backend === "prefetch" && args[0] === "release") return (await import("./distribution/release")).prefetchRelease(args.slice(1));
  if (backend === "prefetch") return (await import("./distribution/runtime")).serveRuntime(args, true);
  const cc = backend === "cc" || backend === "claude";
  if (backend === "daemon" || ((cc || backend === "codex" || backend === "grok" || backend === "dsh") && args[0] === "daemon")) {
    if (backend !== "daemon") args.shift();
    if (["install", "runtime"].includes(args[0]) && machine()?.role === "worker") fail("run cli-remote init center first");
    if (args[0] === "release") return (await import("./distribution/release")).serveRelease(args.slice(1));
    process.exit(await (await import("./daemon-cli")).runDaemonCli(args));
  }
  if (!cc && backend !== "codex" && backend !== "grok" && backend !== "dsh") fail(usage);

  let flag: string | undefined, permission: CodexMode | undefined;
  let initial: string | undefined, transport: "on" | "off" | undefined;
  let mode: "acp" | "doctor" | "shim" | "serve" = "acp";
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--host") flag = args.shift() || fail("--host requires a value");
    else if (arg.startsWith("--host=")) flag = arg.slice(7);
    else if (arg === "--daemon" || (backend === "codex" && arg === "--direct")) {
      const value = arg === "--daemon" ? "on" : "off";
      if (transport && transport !== value) fail("--direct and --daemon are mutually exclusive");
      process.env.CLI_REMOTE_DAEMON = transport = value;
    }
    else if (backend === "codex" && (arg === "--mode" || arg === "--full-access")) {
      permission = parseMode(arg === "--full-access" ? "full-access" : args.shift(), permission);
    }
    else if (arg === "--mode" && !initial) {
      initial = args.shift() || fail("--mode requires a value");
      if (cc && !["default", "acceptEdits", "plan", "auto", "bypassPermissions"].includes(initial)) fail("unknown Claude permission mode");
    }
    else if (arg === "doctor") mode = "doctor";
    else if (arg === "--help" || arg === "-h") return console.log(usage);
    else if (arg === "--version" || arg === "-v") return console.log(pkg.version);
    else if (cc && (arg === "--cli" || arg === "--helper")) {
      const target = await host(flag, true);
      const ssh = await import("./claude/ssh");
      if (arg === "--helper") {
        const probe = ssh.daemonEnabled() ? await ssh.probeHost(target) : undefined;
        if (ssh.useDaemon(probe)) process.exit(await ssh.daemonHelper(target, args, data => process.stdout.write(data)));
      } else if (ssh.daemonExplicitlyRequested()) fail("--cli uses direct SSH and cannot be combined with required daemon mode");
      process.exit(await ssh.runRemote(target, args, process.cwd()));
    } else if (cc && arg === "--serve") mode = "serve";
    else if (backend === "codex" && arg === "--app-server" && args.length === 1 && args.shift() === "app-server") mode = "shim";
    else fail("unsupported arguments. See --help");
  }

  if (backend === "codex") autoReviewTimeout();
  const target = await host(flag, cc);
  if (mode === "shim" && !process.env.CLI_REMOTE_CENTER_ID) throw new Error("missing verified center identity");
  if (standalone && !selected && mode === "doctor" && machine()?.role === "worker") {
    // Probe the locally active build. Only explicit sync or an ACP launch
    // should fetch or activate new software.
    await (await import("./distribution/release")).selectCachedWorker(target);
  }
  if (standalone && !selected && mode === "acp") {
    await (await import("./distribution/release")).selectWorker(target, cc);
  }
  // Pin identity before selecting a history directory or starting an adapter.
  const direct = cc ? !(await import("./claude/ssh")).daemonEnabled()
    : backend === "codex" && process.env.CLI_REMOTE_DAEMON === "off";
  if (mode === "acp") process.env.CLI_REMOTE_CENTER_ID = await (await import("./workers")).sessionCenter(target, cc);
  if (mode === "acp") (await import("./connections")).beginConnection(cc ? "cc" : backend, target, !direct);
  if (standalone && mode === "doctor" && backend === "codex") {
    const state = await (await import("./distribution/runtime")).runtimeState();
    if (state === "damaged") fail("worker runtime damaged. Start Codex to repair it.");
    if (state === "missing") {
      const center = await (await import("./workers")).contact(target);
      if (center.version !== pkg.version) fail("worker and center versions differ. Run cli-remote update");
      if (!direct && center.daemon === false) fail("center daemon unavailable");
      console.log("worker runtime: missing (not installed, will install on first Codex use)");
      console.log("exec-server, sandbox and full access: not tested");
      return;
    }
  }
  if (mode === "doctor") {
    const m = machine();
    if (m?.role === "worker" && m.host === target) {
      const center = await (await import("./workers")).contact(target);
      if (center.version !== pkg.version) fail("worker and center versions differ. Run cli-remote update");
    }
  }
  if (standalone && mode === "acp") {
    if (backend === "codex") await (await import("./distribution/runtime")).installRuntime(target);
    await (await import("./distribution/release")).commitWorker(target);
  }
  if (mode === "acp") logEvent(cc ? "cc" : backend, "started");
  if (backend === "grok" || backend === "dsh") {
    const start = initial === undefined ? undefined : (await import("./worker-acp/permissions")).workerMode(initial);
    return (await import("./worker-acp/server")).serve(backend, target, mode === "doctor", start);
  }
  if (cc) {
    if (mode === "doctor") return (await import("./claude/server")).doctor(target);
    if (mode === "serve") return (await import("./claude/server")).serve(target);
    return (await import("./claude/client")).runClaude(target, initial);
  }
  if (mode === "acp") (await import("./codex/client")).start(target, permission);
  else await (await import("./codex/server")).serve(target, mode === "doctor", permission);
}

const args = process.argv.slice(2);
const cmd = args[0] === "--selected" ? args[1] : args[0];
const event = cmd === "update" && args.includes("--rollback") ? "rollback" : cmd;
try {
  await main(args);
  if (event && ["init", "unbind", "update", "rollback", "cleanup", "usage"].includes(event)) {
    logEvent(event, process.exitCode ? "failed" : "ok");
  }
} catch (error) {
  if (event) logEvent(event, "failed", category(error));
  fail(error instanceof Error ? error.message : "startup failed");
}
