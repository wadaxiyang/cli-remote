import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { laboratory } from "./reliability";
import { until } from "./transport";

// Only the public CLI's model API is replaced. Leave dynamic tool discovery,
// the pre-tool hook, the ACP permission request and worker MCP dispatch intact.
const bin = process.env.CLI_REMOTE_TEST_GROK;
const command = "pwd >> executions && for i in {1..250}; do test -f release && break; sleep .02; done; test -f release && cat marker";

function chat(model: string, text: string, tool?: { name: string; args: object }) {
  const id = crypto.randomUUID();
  const row = (delta: object, finish_reason: string | null = null) =>
    "data: " + JSON.stringify({ id: "chatcmpl-" + id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000),
      model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
  const output = tool ? { tool_calls: [{ index: 0, id: "call_" + id, type: "function",
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: text };
  return new Response(row({ role: "assistant", ...output }) + row({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
}

if (bin) for (const decision of ["allow", "deny", "cancel", "invalid review"] as const)
test("public Grok with a local streaming model during SSH loss, " + decision, async () => {
  const automatic = decision === "invalid review";
  const review = Promise.withResolvers<void>();
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const w = lab.worker(0);
  const marker = crypto.randomUUID(), prompt = crypto.randomUUID();
  const model = Promise.withResolvers<void>(), approval = Promise.withResolvers<boolean>();
  const file = join(w.work, "executions"), release = join(w.work, "release");
  const requests: string[] = [];
  let calls = 0, reviews = 0, invalid = false;
  const fail = () => { invalid = true; return new Response(null, { status: 400 }); };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, error: fail,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/models")) return Response.json({ object: "list",
        data: [{ id: "grok-4", object: "model", owned_by: "xai" }] });
      // Advertise only Chat Completions. Unsupported API probes receive no
      // model response. Ignore auxiliary requests without tools in the count.
      if (!path.endsWith("/chat/completions")) return new Response(null, { status: 404 });
      const body: any = await req.json();
      if (!body.tools?.length) {
        if (automatic && calls === 2 && JSON.stringify(body.messages).includes("worker__Bash")) {
          reviews++;
          await review.promise;
          // Intentionally no valid verdict. No permission should be inferred.
          return chat(body.model, "Fixture without a verdict");
        }
        return chat(body.model, "Fixture");
      }
      const last = body.messages.at(-1);
      if (++calls === 1 && last.role === "user" && JSON.stringify(last).includes(prompt)) {
        await model.promise;
        return chat(body.model, "", { name: "search_tool", args: { query: "Bash" } });
      }
      if (calls === 2 && last.role === "tool" && JSON.stringify(last).includes("worker__Bash"))
        return chat(body.model, "", { name: "worker__Bash", args: { command } });
      if (calls === 3 && last.role === "tool") {
        const result = JSON.stringify(last);
        if (automatic && /blocked/i.test(result) && /auto/i.test(result) && !result.includes(marker))
          return chat(body.model, "blocked");
        if (!automatic && result.includes(marker)) return chat(body.model, marker);
      }
      return fail();
    },
  });
  try {
    const url = "http://127.0.0.1:" + server.port;
    writeFileSync(join(lab.center, ".local/bin/grok"), `#!/bin/sh
export HTTP_PROXY=http://127.0.0.1:0 HTTPS_PROXY=http://127.0.0.1:0 NO_PROXY=127.0.0.1,localhost
export XAI_API_KEY=xai-fixture-nonfunctional GIT_ALLOW_PROTOCOL=file
if [ "$1" = agent ]; then
  shift
  exec ${quote(bin)} agent --cli-chat-proxy-base-url ${url} --xai-api-base-url ${url} --grok-ws-url ws://127.0.0.1:${server.port} --grok-ws-origin ${url} "$@"
fi
exec ${quote(bin)} "$@"
`, { mode: 0o700 });
    writeFileSync(join(w.work, "marker"), marker);
    const peer = await w.open("grok", async id => {
      requests.push(id);
      return !automatic && requests.length === 1 && await approval.promise;
    });
    const params = { cwd: w.work, mcpServers: [] };
    const { sessionId, configOptions } = await peer.call("session/new", params);
    expect(configOptions.at(-1).currentValue).toBe("manual");
    if (automatic) {
      const changed = await peer.call("session/set_config_option", { sessionId, configId: "mode", value: "auto" });
      expect(changed.configOptions.at(-1).currentValue).toBe("auto");
    }
    const [original] = (await lab.status()).instances;
    expect(original?.pid).toBeGreaterThan(1);
    const turn = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    let finished = false;
    void turn.then(() => { finished = true; }, () => { finished = true; });
    await until("Grok inference", () => calls > 0);
    await w.cut(true);
    model.resolve();
    w.online();
    if (automatic) {
      await until("Grok policy review", () => w.connection()?.state === "connected" && reviews === 1);
      await w.cut(true);
      review.resolve();
      await until("Grok denied invalid review", () => calls === 3);
      expect(existsSync(file)).toBeFalse();
    } else {
      await until("Grok permission", () => w.connection()?.state === "connected" && requests.length > 0);
      expect(requests).toEqual([sessionId]);
      expect(calls).toBe(2);
      await w.cut(true);
      if (decision === "cancel") {
        peer.send({ method: "session/cancel", params: { sessionId } });
        await until("Grok cancellation", () => finished || w.connection()?.pendingInputs > 0);
      }
      approval.resolve(decision !== "deny");
    }
    w.online();
    await until("Grok approval reconnect", () => w.connection()?.state === "connected");
    const allowed = decision === "allow";
    if (allowed) {
      await until("Grok worker append", () => existsSync(file) && readFileSync(file, "utf8") === w.work + "\n");
      await w.cut(true);
      writeFileSync(release, "");
      await until("Grok queued result", () => w.connection()?.pendingInputs > 0);
      w.online();
    }
    const reply = await turn;
    expect(reply.stopReason).toBe(allowed || automatic ? "end_turn" : "cancelled");
    await until("Grok confirmed replay", () => w.connection()?.state === "connected" && w.connection()?.pendingInputs === 0);
    expect(w.connection()?.reconnects).toBe(allowed ? 3 : 2);
    expect(requests).toEqual(automatic ? [] : [sessionId]);
    expect(peer.messages).toEqual(automatic ? ["blocked"] : allowed ? [marker] : []);
    expect(peer.messageSessions).toEqual(allowed || automatic ? [sessionId] : []);
    expect((await lab.status()).instances).toMatchObject([{ id: original!.id, pid: original!.pid, state: "running" }]);
    expect(existsSync(join(original!.cwd, "executions"))).toBeFalse();
    await peer.close();
    if (allowed) {
      const next = await w.open("grok", false);
      await next.call("session/load", { ...params, sessionId });
      expect(next.messages.filter(text => text === marker)).toHaveLength(1);
      await next.close();
      expect(readFileSync(file, "utf8")).toBe(w.work + "\n");
    } else expect(existsSync(file)).toBeFalse();
    expect(calls).toBe(allowed || automatic ? 3 : 2);
    expect(reviews).toBe(automatic ? 1 : 0);
    expect(invalid).toBeFalse();
  } finally {
    model.resolve();
    approval.resolve(false);
    review.resolve();
    w.online();
    try { await lab.close(); }
    finally { server.stop(true); }
  }
}, 30000);
