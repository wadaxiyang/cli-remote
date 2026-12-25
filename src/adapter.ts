import { spawn } from "node:child_process";
import { frames, type Frame } from "./wire";

// Each upstream owns the ACP session. Share only stdio and process lifetime.
export function adapterProcess(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const adapter = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
  let closing = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const alive = () => adapter.exitCode === null && adapter.signalCode === null;
  function shutdown(error?: Error) {
    if (closing) return;
    closing = true;
    if (error) {
      console.error("cli-remote:", error.message);
      process.exitCode = 1;
    }
    process.stdin.pause();
    adapter.stdin.end();
    deadline = setTimeout(() => {
      if (alive()) adapter.kill("SIGTERM");
      deadline = setTimeout(() => {
        // Only the owned adapter is a signal target. A descendant holding
        // inherited pipes must not keep this closed ACP connection alive.
        if (alive()) adapter.kill("SIGKILL");
        adapter.stdin.destroy();
        adapter.stdout.destroy();
      }, 1500).unref();
    }, 3000).unref();
  }
  adapter.on("error", shutdown);
  adapter.stdin.on("error", shutdown);
  adapter.on("close", code => {
    clearTimeout(deadline);
    process.exitCode ||= code ?? 1;
    process.stdin.pause();
  });
  process.on("SIGTERM", () => shutdown()).on("SIGINT", () => shutdown());
  process.stdin.on("end", () => shutdown());

  const toClient = (frame: Frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const toAgent = (frame: Frame) => adapter.stdin.write(JSON.stringify(frame) + "\n");
  return {
    toClient, toAgent, shutdown,
    fromClient: (handle: (frame: Frame) => void) => frames(process.stdin, frame => {
      if (frame.method === "session/rewind" || frame.method === "_session/rewind") {
        if (frame.id != null) toClient({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Unsupported session operation" } });
        return;
      }
      if (frame.method === "initialize") {
        const caps = frame.params?.clientCapabilities ?? frame.params?.capabilities;
        if (caps?.session) delete caps.session.rewind;
      }
      // Adapt Paseo's metadata to the official adapters' ACP append mode.
      // A native ACP systemPrompt always takes precedence.
      const params = frame.params;
      if ((frame.method === "session/new" || frame.method === "session/load") && params?._meta) {
        const text = params._meta.cliRemoteAppendPrompt;
        if (typeof text === "string") {
          delete params._meta.cliRemoteAppendPrompt;
          if (text.trim()) params.systemPrompt ??= { mode: "append", content: [{ type: "text", text }] };
        }
      }
      handle(frame);
    }, shutdown),
    fromAgent: (handle: (frame: Frame) => void) => frames(adapter.stdout, frame => {
      const caps = frame.result?.agentCapabilities ?? frame.result?.capabilities;
      if (caps?.sessionCapabilities?.systemPrompt || caps?.session?.systemPrompt)
        caps._meta = { ...caps._meta, cliRemoteAppendPrompt: 1 };
      if (caps && process.env.CLI_REMOTE_SESSION_POLICY) caps._meta = { ...caps._meta, cliRemoteSessionPolicy: 1 };
      if (caps?.sessionCapabilities) delete caps.sessionCapabilities.rewind;
      if (caps?.session) delete caps.session.rewind;
      handle(frame);
    }, shutdown),
  };
}
