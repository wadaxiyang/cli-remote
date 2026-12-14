// Adapted from AkaraChen/cc-remote/test/e2e/client.ts (MIT). No vendor login.
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { loopback } from "./loopback";
import type { Frame } from "../../src/wire";

const root = join(import.meta.dir, "../..");

function client(work: string, env: NodeJS.ProcessEnv, approve: boolean) {
  const child = spawn(process.execPath, [join(root, "src/main.ts"), "codex"], {
    cwd: work, env, stdio: ["pipe", "pipe", "pipe"],
  });
  let serial = 0;
  let log = "";
  const pending = new Map<number, (reply: Frame) => void>();
  const events: string[] = [];
  child.stderr.on("data", c => { log += c; });
  const send = (message: Frame) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const exited = new Promise<void>(resolve => child.on("close", () => {
    for (const done of pending.values()) done({ error: "unexpected exit " + log });
    resolve();
  }));
  createInterface({ input: child.stdout }).on("line", line => {
    const msg = JSON.parse(line);
    if (!msg.method) return pending.get(msg.id)?.(msg);
    events.push(msg.method);
    if (msg.method === "session/request_permission") {
      const opt = msg.params.options.find((o: any) => o.kind === "allow_once");
      send({ id: msg.id, result: { outcome: approve && opt ?
        { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" } } });
    }
  });
  async function call(method: string, params: object = {}) {
    const id = ++serial;
    const result = new Promise<Frame>(resolve => pending.set(id, resolve));
    send({ id, method, params });
    const reply = await result;
    pending.delete(id);
    if (reply.error) throw new Error(JSON.stringify(reply.error) + log);
    return reply.result;
  }
  return { call, events, send, close: async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(timer);
    if (child.exitCode !== 0) throw new Error("bad exit: " + log);
  } };
}

test("upstream ACP + two Codex processes: approvals, mirror and resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-test-"));
  const work = join(dir, "worker project"), home = join(dir, "worker");
  const host = join(dir, "host");
  for (const path of [work, home, host]) mkdirSync(path, { recursive: true });
  const env = {
    HOME: home, CODEX_HOME: home, SIDE: "worker", SHELL: "/bin/bash",
    PATH: join(root, "node_modules/.bin") + ":" + process.env.PATH,
    CLI_REMOTE_HOST: process.env.CLI_REMOTE_TEST_SSH === "1" ? "127.0.0.1" : "fakehost",
    CLI_REMOTE_SSH: `"${import.meta.dir}/fakessh"`,
    FAKE_HOST_HOME: host,
  };
  const inputs: any[] = [];
  let onPrompt: (() => void) | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/responses")) return new Response(null, { status: 404 });
      const body = await req.json() as any;
      const last = body.input.at(-1);
      inputs.push(last);
      if (onPrompt) {
        onPrompt();
        return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
      }
      const id = inputs.length;
      const item = last.type === "function_call_output"
        ? { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: "done" }] }
        : { type: "function_call", name: "exec_command", id: "fc_" + id, call_id: "c" + id,
          arguments: JSON.stringify({ cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: edit-" + id +
            ".txt\n+created by Codex\n*** End Patch\nPATCH" }) };
      const response = { id: "resp_" + id, model: body.model, status: "completed", output: [item] };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  writeFileSync(join(host, "config.toml"), `model="gpt-5.4"
model_provider="mock"
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${server.port}/v1"
wire_api="responses"
`);
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    if (env.CLI_REMOTE_HOST === "127.0.0.1") {
      ssh = await loopback(dir, host, env.PATH);
      env.CLI_REMOTE_SSH = ssh.ssh;
    }
    const doctor = Bun.spawn([process.execPath, "--no-env-file", join(root, "src/main.ts"), "codex", "doctor"], {
      cwd: work, env, stdout: "pipe", stderr: "pipe",
    });
    const [report, diagnostics, code] = await Promise.all([
      new Response(doctor.stdout).text(), new Response(doctor.stderr).text(), doctor.exited,
    ]);
    expect(code, diagnostics).toBe(0);
    expect(report).toContain("exec-server: authenticated, " + work);
    expect(report).toContain("account: custom provider");
    expect(inputs).toBeEmpty();
    let sessionId = "";
    for (const approve of [true, false]) {
      const acp = client(work, env, approve);
      try {
        const init = await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        expect(init.agentCapabilities.sessionCapabilities.fork).toBeUndefined();
        expect(init.authMethods).toEqual([]);
        const params = { cwd: work, mcpServers: [] };
        if (approve) {
          sessionId = (await acp.call("session/new", params)).sessionId;
          expect(sessionId).toBeTruthy();
        } else {
          const list = await acp.call("session/list", { cwd: work });
          expect(list.sessions.map((s: any) => s.sessionId)).toEqual([sessionId]);
          await acp.call("session/load", { ...params, sessionId });
        }
        await acp.call("session/set_mode", { sessionId, modeId: "workspace-write" });
        const r = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "make a patch" }] });
        expect(acp.events).toContain("session/request_permission");
        expect(r.stopReason).toBe(approve ? "end_turn" : "cancelled");
        if (!approve) {
          expect(inputs).toHaveLength(3);
          onPrompt = () => acp.send({ method: "session/cancel", params: { sessionId } });
          const cancelled = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "wait" }] });
          expect(cancelled.stopReason).toBe("cancelled");
        }
      } finally {
        await acp.close();
      }
      expect(readFileSync(join(work, "edit-1.txt"), "utf8")).toContain("created by Codex");
      expect(existsSync(join(host, "edit-1.txt"))).toBe(false);
    }
    expect(inputs).toHaveLength(4);
    expect(existsSync(join(work, "edit-3.txt"))).toBe(false);
    const files = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: home, absolute: true, dot: true })];
    const transcript = files.find(f => f.endsWith(sessionId + ".jsonl"))!;
    expect(readFileSync(transcript, "utf8")).toContain("done");
  } finally {
    await ssh?.stop();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
