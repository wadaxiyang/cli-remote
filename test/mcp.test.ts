import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "../src/mcp/bridge";
import { mcpGateway } from "../src/mcp/gateway";
import { until } from "./e2e/transport";

test("revoking one MCP route closes its transport and leaves siblings available", async () => {
  const lifetime = new AbortController();
  const gateway = mcpGateway(lifetime.signal);
  const aborted: string[] = [];
  const open = (name: string) => {
    const scope = new AbortController();
    const config = gateway.expose(gateway.port, signal => {
      signal.addEventListener("abort", () => aborted.push(name), { once: true });
      return new McpServer({ name, version: "1" });
    }, undefined, scope.signal);
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.http_headers } });
    return { scope, config, client, transport };
  };
  const a = open("one"), b = open("two");
  try {
    await Promise.all([a.client.connect(a.transport), b.client.connect(b.transport)]);
    await a.client.ping();
    a.scope.abort();
    expect(aborted).toEqual(["one"]);
    for (const headers of [a.config.http_headers, { ...a.config.http_headers, "mcp-session-id": a.transport.sessionId! }])
      expect((await fetch(a.config.url, { headers })).status).toBe(403);
    expect(await b.client.ping()).toEqual({});
    await b.transport.terminateSession();
    expect(aborted).toEqual(["one", "two"]);
  } finally {
    lifetime.abort();
    await Promise.all([a.client.close(), b.client.close()]);
  }
});

test("an aborted MCP route closes a stdio child still negotiating initialize", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-mcp-negotiation-"));
  const signal = new AbortController();
  const proxy = bridge("delayed", { type: "stdio", command: process.execPath, args: ["--no-env-file", "-e", `
    import { writeFileSync } from "node:fs";
    process.stdin.once("end", () => process.exit(0)).resume();
    writeFileSync("ready", String(process.pid));
    setTimeout(() => process.exit(0), 3000);
  `] }, dir, signal.signal);
  const [local, upstream] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  try {
    await proxy.instance.connect(local);
    await client.connect(upstream);
    const discovery = client.listTools().then(() => "unexpected success", () => "closed");
    const ready = join(dir, "ready");
    await until("MCP start", () => existsSync(ready) && Number(readFileSync(ready, "utf8")) > 1);
    const pid = Number(readFileSync(ready, "utf8"));
    signal.abort();
    const result = await Promise.race([discovery, Bun.sleep(1200).then(() => "blocked")]);
    await until("fixture exit", () => !existsSync("/proc/" + pid));
    expect(result).toBe("closed");
  } finally {
    signal.abort();
    await client.close();
    await proxy.instance.close();
    rmSync(dir, { force: true, recursive: true });
  }
}, 10000);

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
