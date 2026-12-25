import { dirname, join } from "node:path";
import { mkdirSync, realpathSync } from "node:fs";
import { localTranscript } from "./sessions";
import { adapterProcess } from "../adapter";
import { workspaceGuard, workspaceState, selfCmd } from "../platform";

export function runClaude(target: string, initial?: string) {
  const [command, ...args] = selfCmd();
  // Upstream searches every project in CLAUDE_CONFIG_DIR, and an unknown ID
  // can otherwise reach the remote CLI even when there is no local transcript.
  const cwd = process.cwd();
  const base = workspaceState("cc", target, cwd), runtime = process.env.CLI_REMOTE_CC_RUNTIME;
  const present = workspaceGuard("cc", base, cwd);
  const config = runtime ? join(base, "runtimes", runtime) : base;
  mkdirSync(config, { recursive: true, mode: 0o700 });
  if (runtime) {
    if (realpathSync(config) !== config) throw new Error("invalid Claude mirror directory");
    // Remember this center even for older projects that only have native
    // mirrors. A subsequent offline --all must not mix the two histories.
    mkdirSync(join(dirname(base), ".external", process.env.CLI_REMOTE_CENTER_ID!), { recursive: true, mode: 0o700 });
  }
  process.env.CLAUDE_CONFIG_DIR = config;
  const { fromClient, fromAgent, toClient, toAgent, shutdown } = adapterProcess(command!, [...args, "cc", "--host", target, "--serve"], process.env);
  fromClient(frame => {
    if (!present()) return shutdown(new Error("Claude workspace changed"));
    const { id, method, params } = frame;
    if (!method) return toAgent(frame);
    const options = params?._meta?.claudeCode?.options;
    if (runtime && (["session/fork", "session/delete", "_session/fork", "_session/delete", "providers/set"].includes(method) ||
        (options && ["resume", "continue", "forkSession", "sessionId", "env", "extraArgs", "settings", "managedSettings",
          "executable", "executableArgs", "pathToClaudeCodeExecutable"].some(key => Object.hasOwn(options, key))))) {
      if (id != null) toClient({ jsonrpc: "2.0", id, error: { code: -32602, message: "unsupported external Claude operation" } });
      return;
    }
    if (method === "session/new" && initial && params && !params._meta?.claudeCode?.options?.resume &&
        !params.configOptions?.some((option: any) => option.configId === "mode")) {
      params.configOptions = [...(params.configOptions ?? []), { configId: "mode", value: initial }];
    }
    const sessionId = params?.sessionId;
    const restore = (method === "session/options" && sessionId != null) || ["session/load", "session/resume", "session/delete", "session/fork"].includes(method);
    // ACP v1 also supports resuming via session/new metadata. The center
    // might know that UUID even when this worker has no such conversation.
    const owns = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/i.test(value) && localTranscript(value, cwd);
    if ((params?.cwd && params.cwd !== cwd) || (restore && !owns(sessionId)) ||
        (options?.resume !== undefined && !owns(options.resume))) {
      if (id != null) toClient({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown session or wrong project directory" } });
      return;
    }
    toAgent(frame);
  });
  fromAgent(frame => {
    if (!present()) return shutdown(new Error("Claude workspace changed"));
    if (runtime) {
      const caps = frame.result?.agentCapabilities ?? frame.result?.capabilities;
      for (const session of [caps?.session, caps?.sessionCapabilities]) {
        if (session) { delete session.delete; delete session.fork; }
      }
    }
    toClient(frame);
  });
}
