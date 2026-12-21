import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mcpGateway } from "../src/mcp/gateway";

test("Codex MCP proxy keeps worker secrets local and checks each session's endpoint", async () => {
  const signal = new AbortController();
  const local = mcpGateway(signal.signal);
  const secret = crypto.randomUUID();
  let calls = 0;
  const backend = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      if (req.headers.get("authorization") !== "Bearer " + secret) return new Response(null, { status: 403 });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { method, id, params } = await req.json() as any;
      if (id == null) return new Response(null, { status: 202 });
      let result;
      if (method === "initialize") result = {
        protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "local", version: "1" },
      };
      if (method === "tools/list") result = { tools: ["ping", "spawn_agent"].map(name => ({ name, inputSchema: { type: "object" } })) };
      if (method === "tools/call") {
        calls++;
        result = { content: [{ type: "text", text: "pong" }] };
      }
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  const client = new Client({ name: "test", version: "1" });
  try {
    const config = local.publish({
      http: { url: backend.url.href, http_headers: { authorization: "Bearer " + secret } },
      stdio: { command: "/local/worker/tool", args: [secret], env: { SECRET: secret } },
    }, local.port);
    expect(JSON.stringify(config)).not.toContain(secret);
    expect(JSON.stringify(config)).not.toContain("/local/worker/tool");
    expect(JSON.stringify(config)).not.toContain(backend.url.href);
    const http = config.http!, stdio = config.stdio!;
    expect((await fetch(http.url)).status).toBe(403);
    expect((await fetch(http.url, { headers: stdio.http_headers })).status).toBe(403);
    const transport = new StreamableHTTPClientTransport(new URL(http.url), { requestInit: { headers: http.http_headers } });
    await client.connect(transport);
    const wrong = await fetch(stdio.url, { headers: { ...stdio.http_headers, "mcp-session-id": transport.sessionId! } });
    expect(wrong.status).toBe(404);
    // Ordinary sessions keep their original MCP tools, even when a name is
    // reserved for delegation in a workspace team.
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["ping", "spawn_agent"]);
    expect((await client.callTool({ name: "ping", arguments: {} })).content).toEqual([{ type: "text", text: "pong" }]);
    expect((await client.callTool({ name: "spawn_agent", arguments: {} })).isError).not.toBeTrue();
    expect(calls).toBe(2);
    await transport.terminateSession();
  } finally {
    await client.close();
    signal.abort();
    backend.stop(true);
  }
});
