// Adapted from AkaraChen/cc-remote/test/e2e/client.ts (MIT). No vendor login.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Frame } from "../../src/wire";

export const binary = process.env.CLI_REMOTE_TEST_BIN;
export const entry = binary ? [binary] : [process.execPath, "--no-env-file", join(import.meta.dir, "../../src/main.ts")];

export function client(backend: "cc" | "codex" | "grok" | "dsh", work: string, env: NodeJS.ProcessEnv,
  approve: boolean | ((sessionId: string) => Promise<boolean>), args: string[] = []) {
  const child = spawn(entry[0]!, [...entry.slice(1), backend, ...args], {
    cwd: work, env, stdio: ["pipe", "pipe", "pipe"],
  });
  let serial = 0;
  let log = "";
  let timedOut: "request" | "close" | undefined;
  const pending = new Map<number, (reply: Frame) => void>();
  const events: string[] = [];
  const messages: string[] = [];
  const messageSessions: string[] = [];
  child.stderr.on("data", c => { log += c; });
  const send = (message: Frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const exited = new Promise<void>(resolve => child.on("close", () => {
    for (const done of pending.values()) done({ error: "unexpected exit " + log });
    resolve();
  }));
  createInterface({ input: child.stdout }).on("line", async line => {
    const msg = JSON.parse(line);
    if (!msg.method) return pending.get(msg.id)?.(msg);
    events.push(msg.method);
    const update = msg.params?.update;
    if (msg.method === "session/update" && ["agent_message_chunk", "user_message_chunk"].includes(update?.sessionUpdate) &&
        update.content?.type === "text") {
      messageSessions.push(msg.params.sessionId);
      messages.push(update.content.text);
    }
    if (msg.method === "session/request_permission") {
      const opt = msg.params.options.find((o: any) => o.kind === "allow_once");
      const allow = typeof approve === "function" ? await approve(msg.params.sessionId) : approve;
      if (!child.stdin.writable) return;
      send({ id: msg.id, result: { outcome: allow && opt ?
        { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
    }
  });
  async function call(method: string, params: object = {}, deadlineMs = binary && method === "initialize" ? 45_000 : 15_000) {
    const id = ++serial;
    const result = new Promise<Frame>(resolve => pending.set(id, resolve));
    send({ id, method, params });
    const timer = setTimeout(() => { timedOut = "request"; child.kill(); }, deadlineMs);
    const reply = await result;
    clearTimeout(timer);
    pending.delete(id);
    if (reply.error) throw new Error(JSON.stringify(reply.error) + log);
    return reply.result;
  }
  return { pid: child.pid, call, events, messages, messageSessions, send, hasDiagnostic: (text: string) => log.includes(text), close: async () => {
    child.stdin.end();
    const timer = setTimeout(() => { timedOut ??= "close"; child.kill("SIGKILL"); }, 5000);
    await exited;
    clearTimeout(timer);
    if (child.exitCode !== 0 || timedOut) {
      throw new Error(`bad exit: code=${child.exitCode} signal=${child.signalCode} timeout=${timedOut ?? "none"}`);
    }
  } };
}

export function connections(cwd: string, env: NodeJS.ProcessEnv, host?: string) {
  const result = Bun.spawnSync([...entry, "connections", "--json", ...(host ? ["--host", host] : [])], { cwd, env });
  if (!result.success) throw new Error("connections failed: " + result.stderr.toString());
  return JSON.parse(result.stdout.toString()).connections;
}

// A leaf policy carries no delegation targets. Keep the marker out of project
// files and user messages so fixtures can verify how it reaches the model.
export const memberEnv = {
  CLI_REMOTE_SESSION_POLICY: JSON.stringify({
    instructions: "TEAM_MEMBER_ONLY",
    delegation: { server: "paseo", tool: "create_agent", taskField: "initialPrompt", choices: [] },
  }),
};
