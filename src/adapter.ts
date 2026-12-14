import { spawn } from "node:child_process";
import { frames, type Frame } from "./wire";

// Each upstream owns the ACP session. Share only stdio and process lifetime.
export function adapterProcess(command: string, args: string[], env: NodeJS.ProcessEnv) {
  const adapter = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
  let closing = false;
  function shutdown(error?: Error) {
    if (closing) return;
    closing = true;
    if (error) {
      console.error("cli-remote:", error.message);
      process.exitCode = 1;
    }
    process.stdin.pause();
    adapter.stdin.end();
    setTimeout(() => adapter.kill("SIGTERM"), 3000).unref();
  }
  adapter.on("error", shutdown);
  adapter.stdin.on("error", shutdown);
  adapter.on("close", code => {
    process.exitCode ||= code ?? 1;
    process.stdin.pause();
  });
  process.on("SIGTERM", () => shutdown()).on("SIGINT", () => shutdown());
  process.stdin.on("end", () => shutdown());

  const toClient = (frame: Frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const toAgent = (frame: Frame) => adapter.stdin.write(JSON.stringify(frame) + "\n");
  return {
    toClient, toAgent, shutdown,
    fromClient: (handle: (frame: Frame) => void) => frames(process.stdin, handle, shutdown),
    fromAgent: (handle: (frame: Frame) => void) => frames(adapter.stdout, handle, shutdown),
  };
}
