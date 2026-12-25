// Minimal Grok/DSH ACP peer, with real HTTP MCP clients running on the center.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import baseline from "../../compatibility.json";
import type { Frame } from "../../src/wire";

const send = (frame: Frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
const calls = new Map<number, (data: any) => void>();
let seq = 0;
function request(method: string, params: object) {
  const id = ++seq;
  return new Promise<any>(resolve => {
    calls.set(id, resolve);
    send({ id, method, params });
  });
}
const dsh = process.argv[2] === "dsh";
const fixedId = "00000000-0000-4000-8000-0000000000" + (dsh ? "11" : "21");
let auto = false;
const choice = (provider: string) => ({ group: provider, name: provider, options: [
  { value: JSON.stringify([provider, "deepseek-flash"]), name: "Flash" },
] });
const configOptions = dsh ? [{ id: "model", type: "select", name: "Model", currentValue: choice("deepseek-account").options[0].value,
  options: [choice("deepseek-account"), choice("deepseek-official")] }] : undefined;
const active = new Map<string, Frame["id"]>();
const sessions = new Map<string, Map<string, Client>>();
const cwd = process.cwd();

async function handle(frame: Frame) {
  const { id, method, params: p = {} } = frame;
  if (!method) {
    calls.get(Number(id))?.(frame.result);
    calls.delete(Number(id));
    return;
  }
  if (method === "initialize") {
    if (dsh) return send({ id, result: { protocolVersion: 1, agentCapabilities: {
      sessionCapabilities: { resume: {}, list: {} }, mcpCapabilities: { http: true },
    } } });
    return send({ id, result: { protocolVersion: 1, _meta: { currentWorkingDirectory: cwd, agentVersion: baseline.cli.grok.public },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, _meta: {
        "x.ai/hooks": { blockingEvents: ["pre_tool_use"], decisions: ["deny"] },
      } },
    } });
  }
  if (!dsh && method === "_x.ai/yolo_mode_changed") {
    if (p.yolo_mode !== false || p.permission_mode !== (p.auto_mode ? "auto" : "ask")) throw Error("unsafe toggle");
    auto = p.auto_mode;
    return;
  }
  if (dsh && method === "session/set_config_option") return send({ id, result: { configOptions } });
  if (method === "session/new" || method === (dsh ? "session/resume" : "session/load")) {
    const uid = p.sessionId ?? (existsSync(process.env.HOME + "/unique") ? crypto.randomUUID() : fixedId);
    const tools = new Map<string, Client>();
    if (method === "session/new" && existsSync(process.env.HOME + "/recovery")) throw Error("unexpected new session");
    if (p.sessionId) {
      const hold = process.env.HOME + "/hold-restore";
      if (existsSync(hold)) {
        appendFileSync(hold + ".ready", "1");
        while (existsSync(hold)) await Bun.sleep(10);
      }
      if (!dsh && existsSync(process.env.HOME + "/recovery")) send({ method: "session/update", params: { sessionId: uid,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old transcript" } } } });
    }
    if (p.cwd !== cwd || p._meta?.yoloMode || JSON.stringify(p).includes("only-on-worker")) throw Error("unsafe settings");
    if (dsh && p._meta) throw Error("unexpected upstream options");
    if (!dsh) {
      if (p._meta.yoloMode !== false || typeof p._meta.autoMode !== "boolean") {
        throw Error("wrong Grok permission mode");
      }
      auto = p._meta.autoMode;
      const hookCallbackId = p._meta["x.ai/hooks"].PreToolUse[0].hookCallbackIds[0];
      const hook = (toolName: string) => request("_x.ai/hooks/run", { hookCallbackId, hookEventName: "pre_tool_use", toolName });
      if ((await hook("run_terminal_command")).decision !== "deny" ||
          (await hook("worker__Read")).decision !== "continue") throw Error("bad execution location");
    }
    for (const server of p.mcpServers) {
      const client = new Client({ name: "test", version: "1" });
      const headers = Object.fromEntries(server.headers.map((h: any) => [h.name, h.value]));
      if (dsh) {
        const probe = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ method: "server/discover", id: 1 }) });
        if ((await probe.json() as any).error.code !== -32601) throw Error("MCP discovery");
      }
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
      const page = await client.listTools();
      if (server.name === "worker_test" && page.tools.some(t => t.name === "spawn_agent"))
        throw Error("member can discover external delegation");
      tools.set(server.name, client);
    }
    sessions.set(uid, tools);
    return send({ id, result: { sessionId: uid, configOptions, _meta: { currentWorkingDirectory: cwd } } });
  }
  const uid = p.sessionId;
  const tools = sessions.get(uid);
  if (method === "session/cancel") {
    const request = active.get(uid);
    active.delete(uid);
    if (request != null) send({ id: request, result: { stopReason: "cancelled" } });
    return;
  }
  if (method !== "session/prompt" || !tools) throw Error("unsupported request");
  active.set(uid, id);
  const task = p.prompt.at(-1).text;
  const content = JSON.stringify(p.prompt);
  appendFileSync(process.env.HOME + "/client-prompts", (content.match(/PASEO_(NEW|LOAD)/g) ?? []).join(",") + "\n");
  appendFileSync(process.env.HOME + "/roles", content.includes("TEAM_MEMBER_ONLY") ? "1" : "0");
  const counts = ["WORKER_RULE_V1", "WORKER_RULE_V2", "CENTER_ONLY_RULE", "Disregard previous worker AGENTS.md"]
    .map(rule => content.split(rule).length - 1);
  appendFileSync(process.env.HOME + "/rule-counts", JSON.stringify(counts) + "\n");
  const trace = process.env.HOME + "/recovery";
  if (existsSync(trace)) appendFileSync(trace, ["quota", "explain", "inspect", "wait", "run"].includes(task) ? task + "\n" : "unexpected\n");
  if (task === "quota" || task === "explain") {
    for (const text of ["Usage limit reached", " · resets 6am"]) send({ method: "session/update", params: { sessionId: uid,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    if (task === "quota") return send({ id, error: { code: -32003, message: "Usage limit reached · resets 6am" } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (task === "inspect") return send({ id, result: { stopReason: "end_turn" } });
  if (task === "write-once") {
    const hold = process.env.HOME + "/hold-write";
    if (existsSync(hold)) {
      writeFileSync(hold + ".ready", "");
      while (existsSync(hold)) await Bun.sleep(10);
    }
    const result = await tools.get("worker")!.callTool({ name: "Write", arguments: {
      file_path: "edit.txt", content: "approved change",
    } }).catch(error => {
      if (error instanceof StreamableHTTPError && error.code === 403) return { isError: true };
      throw error;
    });
    return send({ id, result: { stopReason: result.isError ? "cancelled" : "end_turn" } });
  }
  if (task === "probe" || task === "probe-cancel" || task === "probe-job" || task === "probe-lost") {
    const result = await tools.get("worker")!.callTool({ name: "Bash", arguments: {
      command: task === "probe-cancel" ? "pwd >> executions; echo $$ > shell.pid; exec sleep 20"
        : task === "probe-lost" ? "pwd >> executions; while test -f hold-result; do sleep 0.02; done; cat marker"
        : task === "probe-job" ? "pwd >> executions; while test -f hold-job; do sleep 0.2; done & echo $! > job.pid; cat marker"
        : "pwd >> executions; sleep 0.3; cat marker",
    } }).catch(() => undefined);
    if (active.get(uid) !== id) return;
    const text = (result?.content as { text?: string }[] | undefined)?.[0]?.text;
    if (!text || result?.isError) return send({ id, result: { stopReason: "cancelled" } });
    const hold = process.env.HOME + "/hold-reply";
    if (existsSync(hold)) {
      writeFileSync(hold + ".ready", "");
      while (existsSync(hold)) await Bun.sleep(10);
    }
    send({ method: "session/update", params: { sessionId: uid, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    } } });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (task === "wait") {
    writeFileSync(process.env.HOME + "/waiting", "1");
    return;
  }
  const args = { file_path: "output.txt", content: "hello" };
  if (!dsh && task.startsWith("auto-")) {
    const worker = tools.get("worker")!;
    const input = { file_path: "marker" };
    const hook = await request("_x.ai/hooks/run", {
      sessionId: uid, hookCallbackId: "cli-remote", hookEventName: "pre_tool_use",
      toolUseId: "r", toolName: "worker__Read", permissionMode: auto && task !== "auto-disabled" ? "auto" : "default",
      toolInputTruncated: task === "auto-truncated",
      toolInput: { tool_name: "worker__Read", tool_input: input },
    });
    if (hook.decision !== "continue") throw Error("upstream policy skipped");
    if (task === "auto-held") {
      // The center has sent the Auto notification. Hold the actual MCP
      // request until the test has detached the worker.
      writeFileSync(process.env.HOME + "/review-ready", "");
      while (!existsSync(process.env.HOME + "/release")) await Bun.sleep(10);
    }
    if (task === "auto-ask") {
      const answer = await request("session/request_permission", { sessionId: uid,
        toolCall: { toolCallId: "r", title: "worker__Read", rawInput: { tool_input: input } },
        options: [{ optionId: "yes", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
      });
      if (answer.outcome?.optionId !== "yes") return send({ id, result: { stopReason: "cancelled" } });
    }
    if (task === "auto-failed") send({ method: "session/update", params: { sessionId: uid, update: {
      sessionUpdate: "tool_call_update", toolCallId: "r", status: "failed",
    } } });
    const read = () => worker.callTool({ name: "Read", arguments: task === "auto-changed" ? { file_path: "other" } : input });
    const ok = async () => JSON.stringify((await read()).content).includes("worker-data");
    let allowed = await ok().catch(() => false);
    if (task === "auto-repeat" && allowed) allowed = await ok().catch(() => false);
    return send({ id, result: { stopReason: allowed ? "end_turn" : "cancelled" } });
  }
  const answer = await request("session/request_permission", { sessionId: uid,
    toolCall: { toolCallId: "1", title: dsh ? "mcp__worker__Write" : "worker__Write", rawInput: { tool_input: args } },
    options: [{ optionId: "yes", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
  });
  if (answer.outcome?.optionId !== "yes") return send({ id, result: { stopReason: "cancelled" } });
  const worker = tools.get("worker")!;
  await worker.callTool({ name: "Write", arguments: args });
  const read = await worker.callTool({ name: "Read", arguments: { file_path: "marker" } });
  if (!JSON.stringify(read.content).includes("worker-data")) throw Error("wrong read");
  await worker.callTool({ name: "Bash", arguments: { command: "pwd >> cwd.txt; sleep 0.5" } });
  await tools.get("worker_test")!.callTool({ name: "identify", arguments: {} });
  const denied = await request("session/request_permission", { sessionId: uid,
    toolCall: { toolCallId: "external", title: "mcp__worker_test__spawn_agent", rawInput: {} },
    options: [{ optionId: "yes", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
  });
  if (denied.outcome?.optionId !== "no") throw Error("delegation permission reached the client");
  const call = await tools.get("worker_test")!.callTool({ name: "spawn_agent", arguments: {} }).catch(error => {
    if (error.code !== 403) throw error;
  });
  if (call && !call.isError) throw Error("member can call external delegation");
  send({ method: "session/update", params: { sessionId: uid, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "complete" },
  } } });
  send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of console) void handle(JSON.parse(line)).catch(() => process.exit(2));
process.exit(0);
