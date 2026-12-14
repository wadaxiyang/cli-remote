// Minimal Grok ACP peer, with real HTTP MCP clients running on the center.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { writeFileSync } from "node:fs";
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
const uid = "grok-session";
let active: Frame["id"];
const tools = new Map<string, Client>();
const cwd = process.cwd();

async function handle(frame: Frame) {
  const { id, method, params: p = {} } = frame;
  if (!method) {
    calls.get(Number(id))?.(frame.result);
    calls.delete(Number(id));
    return;
  }
  if (method === "initialize") {
    return send({ id, result: { protocolVersion: 1, _meta: { currentWorkingDirectory: cwd, agentVersion: "test" },
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, _meta: {
        "x.ai/hooks": { blockingEvents: ["pre_tool_use"], decisions: ["deny"] },
      } },
    } });
  }
  if (method === "session/new" || method === "session/load") {
    if (p.cwd !== cwd || p._meta.yoloMode || JSON.stringify(p).includes("only-on-worker")) throw Error("unsafe settings");
    const hookCallbackId = p._meta["x.ai/hooks"].PreToolUse[0].hookCallbackIds[0];
    const hook = (toolName: string) => request("_x.ai/hooks/run", { hookCallbackId, hookEventName: "pre_tool_use", toolName });
    if ((await hook("run_terminal_command")).decision !== "deny" ||
        (await hook("worker__Read")).decision !== "continue") throw Error("bad execution location");
    for (const server of p.mcpServers) {
      const client = new Client({ name: "test", version: "1" });
      const headers = Object.fromEntries(server.headers.map((h: any) => [h.name, h.value]));
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
      await client.listTools();
      tools.set(server.name, client);
    }
    return send({ id, result: { sessionId: p.sessionId ?? uid, _meta: { currentWorkingDirectory: cwd } } });
  }
  if (method === "session/cancel") {
    return send({ id: active, result: { stopReason: "cancelled" } });
  }
  if (method !== "session/prompt" || p.sessionId !== uid) throw Error("unsupported request");
  active = id;
  const task = p.prompt.at(-1).text;
  if (task === "wait") {
    writeFileSync(process.env.HOME + "/waiting", "1");
    return;
  }
  const args = { file_path: "output.txt", content: "hello" };
  const answer = await request("session/request_permission", { sessionId: uid,
    toolCall: { toolCallId: "1", title: "worker__Write", rawInput: { tool_input: args } },
    options: [{ optionId: "yes", name: "Once", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
  });
  if (answer.outcome?.optionId !== "yes") return send({ id, result: { stopReason: "cancelled" } });
  const worker = tools.get("worker")!;
  await worker.callTool({ name: "Write", arguments: args });
  const read = await worker.callTool({ name: "Read", arguments: { file_path: "marker" } });
  if (!JSON.stringify(read.content).includes("worker-data")) throw Error("wrong read");
  await worker.callTool({ name: "Bash", arguments: { command: "pwd >> cwd.txt; sleep 0.5" } });
  await tools.get("worker_test")!.callTool({ name: "identify", arguments: {} });
  send({ method: "session/update", params: { sessionId: uid, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "complete" },
  } } });
  send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of console) void handle(JSON.parse(line)).catch(() => process.exit(2));
process.exit(0);
