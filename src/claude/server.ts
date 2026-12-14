import { category, logEvent } from "../logs";
import acpPkg from "@agentclientprotocol/claude-agent-acp/package.json";
import pkg from "../../package.json";
import { selfCmd, WINDOWS } from "../platform";

const MIN_CLAUDE = "2.1.248";
function fail(message: string): never {
  logEvent("cc", "failed", category(message));
  console.error(`cli-remote: ${message}`);
  process.exit(1);
}
const older = (a: string, b: string) => {
  const [x, y] = [a, b].map((s) => s.split(/[.-]/).map(Number));
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! < y![i]!;
  return false;
};

export async function doctor(target: string) {
  const { daemonHelper, probeHost, useDaemon } = await import("./ssh");
  console.log(`cli-remote ${pkg.version} (claude-agent-acp ${acpPkg.version})`);
  console.log(`host: ${target}`);
  const probe = await probeHost(target, true, 15_000, true);
  if (useDaemon(probe)) {
    let version = "";
    const code = await daemonHelper(target, ["--version"], data => { version += data; });
    if (code !== 0) fail("could not run claude via cli-remoted");
    probe.claude = version.trim();
  }
  console.log("transport:", probe.version ? "cli-remoted" : "direct SSH");
  if (!probe.claude) fail(`could not run claude on ${target}`);
  console.log(`remote claude: ${probe.claude}`);
  if (older(probe.claude.split(" ")[0]!, MIN_CLAUDE)) fail(`remote claude is older than ${MIN_CLAUDE}. Run \`claude update\` on ${target}.`);
  if (probe.root) console.log(`remote user: root (${probe.sandbox ? "IS_SANDBOX=1" : "bypassPermissions disabled"})`);
  console.log(`daemon: ${probe.version ? `${probe.version} (${probe.ms}ms)` : "disabled"}`);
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
  const shutdown = async () => {
    await acp.dispose().catch((e: unknown) => console.error("cli-remote: cleanup failed:", e));
    process.exit(0);
  };
  acp.closed.then(shutdown);
  process.on("SIGTERM", shutdown).on("SIGINT", shutdown).stdin.resume();
}
