import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Scope } from "./model-settings";

// This child runs only in the daemon's disposable directory. Give the ACP
// settings manager the same project preferences as on the worker, while
// letting the official CLI use the center's login and user settings.
export function prepareCatalog(cwd: string, scope?: Scope) {
  mkdirSync(join(cwd, ".claude"), { mode: 0o700 });
  writeFileSync(join(cwd, ".claude/settings.json"), JSON.stringify(scope?.settings ?? {}), { mode: 0o600 });
}

export async function serveCatalog() {
  const binary = process.env.CLAUDE_CODE_EXECUTABLE!;
  const config = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(process.cwd(), "adapter");
  const { serveAcp, setQueryOptionsTransform, acpProtocolsFromEnv } = await import("@agentclientprotocol/claude-agent-acp");
  setQueryOptionsTransform(options => {
    const env = { ...options.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CONFIG_DIR: config, CLI_REMOTE_CC_CATALOG: "1" };
    return {
      ...options, env, pathToClaudeCodeExecutable: binary,
      persistSession: false, tools: [], strictMcpConfig: true, mcpServers: {}, hooks: {},
      settings: { ...(typeof options.settings === "object" ? options.settings : {}), disableAllHooks: true },
      ...(process.getuid?.() === 0 && !process.env.IS_SANDBOX ? { allowDangerouslySkipPermissions: false } : {}),
    };
  });
  for (const k of ["log", "info", "warn", "debug"] as const) console[k] = console.error;
  const acp = serveAcp(undefined, { protocols: acpProtocolsFromEnv(undefined) });
  process.once("SIGTERM", () => void acp.dispose().finally(() => process.exit(0)));
  process.stdin.resume();
  await acp.closed;
  await acp.dispose();
}
