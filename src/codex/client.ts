import { acpMode, type CodexMode } from "./permissions";
import { adapterProcess } from "../adapter";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import { selfCmd } from "../platform";
import { quote, type Frame } from "../wire";

// The adapter stores bridge errors in data.details, while Paseo displays
// only message. Translate known scope failures without exposing raw RPC data.
const recoveryErrors = new Map([
  ["unknown workspace thread", "Codex session is not registered for this worker and project. Open the original project on the original worker and check the center binding with cli-remote status."],
  ["invalid legacy workspace thread", "Cannot verify the previous Codex session index. Check the original worker and project path. The old history is unchanged."],
  ["unverified legacy workspace thread", "The center could not confirm this Codex session in the current project. Check the center binding and whether the session was archived."],
  ["cannot copy legacy workspace thread", "Could not restore the Codex session index. Check worker storage and file permissions, then reopen the session."],
]);

export function recoveryError(error: unknown) {
  const e = error as { code?: number; message?: string; data?: { details?: string } };
  if (e?.code !== -32603 || e.message !== "Internal error") return error;
  const message = recoveryErrors.get(e.data?.details ?? "");
  return message ? { code: e.code, message } : error;
}

export function start(target: string, permission?: CodexMode) {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-acp-"));
  const shim = join(dir, "codex");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const [command, ...args] = selfCmd();
  const cmd = [command!, ...args, "codex", "--host", target, "--app-server"];
  writeFileSync(shim, `#!/bin/sh\nexec ${cmd.map(quote).join(" ")} "$@"\n`, { mode: 0o700 });

  const env = { ...process.env };
  // Never offer worker credentials or custom provider overrides to the adapter.
  for (const name of ["CODEX_CONFIG", "MODEL_PROVIDER", "DEFAULT_AUTH_REQUEST", "APP_SERVER_LOGS",
    "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "INITIAL_AGENT_MODE"]) delete env[name];
  if (permission) env.INITIAL_AGENT_MODE = acpMode(permission);
  const { toClient, toAgent, shutdown, fromClient, fromAgent } = adapterProcess(
    command!, [...args, "--codex-acp"],
    // A same-named MCP on the center must not silently replace a worker tool.
    { ...env, DISABLE_MCP_CONFIG_FILTERING: "true", CODEX_PATH: shim, CODEX_ACP_PROMPT_SUGGESTIONS: "false", NO_BROWSER: "1" },
  );
  const opening = new Set<Frame["id"]>();
  const creating = new Set<Frame["id"]>();
  const naming = new Map<Frame["id"], Frame>();
  fromClient(frame => {
    const { method, id, params } = frame;
    if (method === "session/new") creating.add(id);
    if (method && (/^(authenticate|auth\/(login|logout)|authentication\/logout|logout|providers\/|_session\/(archive|unarchive|batch_get|list\/)|session\/(fork|delete))/.test(method) ||
        params?.mcpServers?.some((server: any) => server.type && !["stdio", "http"].includes(server.type)) || params?.additionalDirectories?.length ||
        (params?.cwd && params.cwd !== process.cwd()))) {
      creating.delete(id);
      if (id != null) toClient({ jsonrpc: "2.0", id, error: { code: -32602, message: "unsupported operation or wrong project directory" } });
      return;
    }
    if (permission && (method === "session/new" || method === "session/load")) opening.add(id);
    toAgent(frame);
  });
  fromAgent(frame => {
    const { id, result } = frame;
    if (id != null && !frame.method) {
      if (frame.error) frame.error = recoveryError(frame.error);
      // Advertise only supported ACP operations, keeping upstream extensions.
      if (result?.protocolVersion) {
        const caps = result.agentCapabilities ?? result.capabilities;
        result.authMethods = [];
        if (caps) {
          if (caps.auth) delete caps.auth.logout;
          delete caps.providers;
          if (caps.mcpCapabilities) caps.mcpCapabilities.acp = false;
          const session = caps.sessionCapabilities ?? caps.session;
          if (session) {
            if (session.mcp) delete session.mcp.acp;
            for (const key of ["fork", "delete", "additionalDirectories"]) delete session[key];
          }
        }
      }
      if (opening.delete(id) && permission && !frame.error) {
        const actual = result?.configOptions?.find((o: any) => o.category === "mode")?.currentValue ?? result?.modes?.currentModeId;
        if (actual !== acpMode(permission)) return shutdown(new Error("Codex did not accept the selected mode: " + permission));
      }
      const reply = naming.get(id);
      if (reply) {
        naming.delete(id);
        if (frame.error) return shutdown(new Error("could not set local session title"));
        return toClient(reply);
      }
      if (creating.delete(id) && result?.sessionId) {
        // Set the title before the first prompt to avoid an auxiliary model turn.
        const key = randomUUID();
        naming.set(key, frame);
        return toAgent({ jsonrpc: "2.0", id: key, method: "session/set_title", params: {
          sessionId: result.sessionId, title: `${basename(process.cwd())} · ${new Date().toISOString()}`,
        } });
      }
    }
    toClient(frame);
  });
}
