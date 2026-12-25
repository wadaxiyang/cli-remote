import { shutdownChannels } from "../channel";
import { printInstructionCheck } from "../instructions";
import { category, logEvent } from "../logs";
import acpPkg from "@agentclientprotocol/claude-agent-acp/package.json";
import pkg from "../../package.json";
import { selfCmd, WINDOWS } from "../platform";
import { checkVersion, parseVersion } from "../compatibility";

function fail(message: string): never {
  logEvent("cc", "failed", category(message));
  console.error(`cli-remote: ${message}`);
  process.exit(1);
}

export async function doctor(target: string) {
  const { daemonHelper, probeHost, useDaemon } = await import("./ssh");
  console.log(`cli-remote ${pkg.version} (claude-agent-acp ${acpPkg.version})`);
  console.log(`host: ${target}`);
  const probe = await probeHost(target, true, 15_000, true);
  if (probe.external) {
    process.env.CLI_REMOTE_CENTER_ID = await (await import("../workers")).sessionCenter(target, true);
    if (!process.env.CLI_REMOTE_CC_RUNTIME) fail("external Claude binding missing");
    let view = "";
    const code = await daemonHelper(target, ["--cli-remote-check"], data => { view += data; });
    if (code !== 0 || view.trim() !== (await import("./runtime")).checkProtocol) fail("Claude Linux namespace check failed");
    console.log("runtime: linux (isolated)");
    console.log("Linux namespaces, identity and project visibility verified");
    probe.claude = undefined;
  }
  if (useDaemon(probe) && !probe.claude) {
    let version = "";
    const code = await daemonHelper(target, ["--version"], data => { version += data; });
    if (code !== 0) fail("could not run claude via cli-remoted");
    probe.claude = version.trim();
    checkVersion("cc", parseVersion(probe.claude));
  }
  console.log("transport:", probe.version ? "cli-remoted" : "direct SSH");
  if (!probe.claude) fail(`could not run claude on ${target}`);
  console.log(`remote claude: ${probe.claude}`);
  if (probe.root) console.log(`remote user: root (${probe.sandbox ? "IS_SANDBOX=1" : "bypassPermissions disabled"})`);
  console.log(`daemon: ${probe.version ? `${probe.version} (${probe.ms}ms)` : "disabled"}`);
  printInstructionCheck(process.cwd(), "cc");
  console.log("ok");
}

export async function serve(target: string) {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((w: string | Error, ...rest: [{ code?: string }?]) => {
    if (rest[0]?.code !== "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED") emitWarning(w, ...(rest as []));
  }) as typeof process.emitWarning;

  const [{ chmodSync, mkdtempSync, rmSync, writeFileSync }, { tmpdir }, { join }, { acpProtocolsFromEnv, serveAcp, setQueryOptionsTransform }, { remote }, { killAll }, { quote }] = await Promise.all([
    import("node:fs"), import("node:os"), import("node:path"),
    import("@agentclientprotocol/claude-agent-acp"),
    import("./options"), import("./tools"), import("../wire"),
  ]);

  process.on("exit", killAll);
  const name = `claude-${Bun.hash(target).toString(36)}`, command = [...selfCmd(), "cc", "--host", target, "--helper"];
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-claude-"));
  const file = join(dir, WINDOWS ? name + ".cmd" : name);
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, WINDOWS ? `@echo off\r\n${command.map((a) => `"${a}"`).join(" ")} %*\r\n` : `#!/bin/sh\nexec ${command.map(quote).join(" ")} "$@"\n`);
  if (!WINDOWS) chmodSync(file, 0o755);
  process.env.CLAUDE_CODE_EXECUTABLE = file;

  setQueryOptionsTransform(remote(target));
  for (const k of ["log", "info", "warn", "debug"] as const) console[k] = console.error;
  process.on("unhandledRejection", (reason) => console.error("cli-remote: unhandled rejection:", reason));
  const acp = serveAcp(undefined, { protocols: acpProtocolsFromEnv(Bun.env.CLAUDE_AGENT_ACP_PROTOCOL) });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await acp.dispose().catch((e: unknown) => console.error("cli-remote: cleanup failed:", e));
    await shutdownChannels();
    process.exit(0);
  };
  acp.closed.then(shutdown);
  process.on("SIGTERM", shutdown).on("SIGINT", shutdown).stdin.resume();
}
