import { localTranscript } from "./sessions";
import { adapterProcess } from "../adapter";
import { workspaceState, selfCmd } from "../platform";

export function runClaude(target: string, initial?: string) {
  const [command, ...args] = selfCmd();
  // Upstream searches every project in CLAUDE_CONFIG_DIR, and an unknown ID
  // can otherwise reach the remote CLI even when there is no local transcript.
  const cwd = process.cwd();
  process.env.CLAUDE_CONFIG_DIR = workspaceState("cc", target, cwd);
  const { fromClient, fromAgent, toClient, toAgent } = adapterProcess(command!, [...args, "cc", "--host", target, "--serve"], process.env);
  fromClient(frame => {
    const { id, method, params } = frame;
    if (!method) return toAgent(frame);
    if (method === "session/new" && initial && params && !params._meta?.claudeCode?.options?.resume &&
        !params.configOptions?.some((option: any) => option.configId === "mode")) {
      params.configOptions = [...(params.configOptions ?? []), { configId: "mode", value: initial }];
    }
    const sessionId = params?.sessionId;
    const restore = ["session/load", "session/resume", "session/delete", "session/fork"].includes(method);
    if ((params?.cwd && params.cwd !== cwd) || (restore &&
        (typeof sessionId !== "string" || !/^[a-f0-9-]{36}$/i.test(sessionId) || !localTranscript(sessionId, cwd)))) {
      if (id != null) toClient({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown session or wrong project directory" } });
      return;
    }
    toAgent(frame);
  });
  fromAgent(toClient);
}
