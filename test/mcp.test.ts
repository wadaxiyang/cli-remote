import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge } from "../src/mcp/bridge";
import { mcpGateway } from "../src/mcp/gateway";
import { Sessions } from "../src/sessions";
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

test("Codex MCP cannot finish an authorized call in a replaced project after upstream startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-mcp-owner-")), project = join(root, "project");
  mkdirSync(project);
  const sessions = new Sessions("codex", "center", project, "worker", root);
  const lifetime = new AbortController();
  const gateway = mcpGateway(lifetime.signal, sessions.present);
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let calls = 0;
  const backend = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { method, id, params } = await req.json() as any;
      if (id == null) return new Response(null, { status: 202 });
      if (method === "initialize") {
        ready.resolve();
        await release.promise;
        return Response.json({ jsonrpc: "2.0", id, result: {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" },
        } });
      }
      if (method === "tools/call") calls++;
      return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
    },
  });
  const client = new Client({ name: "test", version: "1" });
  try {
    const config = { sample: { url: backend.url.href } };
    const { url, http_headers: headers } = gateway.publish(config, gateway.port).sample!;
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
    await client.connect(transport);
    const result = client.callTool({ name: "sample", arguments: {} }).then(r => !!r.isError, () => true);
    await ready.promise;
    renameSync(project, join(root, "old"));
    mkdirSync(project);
    release.resolve();
    const refused = await result;
    expect(calls).toBe(0);
    expect(refused).toBeTrue();
    expect((await fetch(url, { headers: { ...headers, "mcp-session-id": transport.sessionId! } })).status).toBe(403);
    expect(() => gateway.publish(config, gateway.port)).toThrow();
  } finally {
    release.resolve();
    await client.close();
    lifetime.abort();
    backend.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an aborted gateway cannot publish a new endpoint", () => {
  const lifetime = new AbortController();
  const gateway = mcpGateway(lifetime.signal);
  lifetime.abort();
  expect(() => gateway.publish({ sample: { command: "unused" } }, gateway.port)).toThrow();
  expect(() => mcpGateway(lifetime.signal)).toThrow();
});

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

for (const fault of ["revoked", "exit"]) test("worker MCP: " + fault + " cannot authorize or replay a stale call", async () => {
  const home = mkdtempSync(join(tmpdir(), "cr-bridge-call-"));
  const lifetime = new AbortController(), turn = new AbortController();
  let valid = true;
  const proxy = bridge("fixture", {
    type: "stdio", command: process.execPath, env: { HOME: home, TMPDIR: home, FAULT: fault },
    args: ["--no-env-file", "-e", `
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      appendFileSync("started", "s");
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id == null) continue;
        let result = {};
        if (method === "initialize") {
          writeFileSync("ready", "");
          while (process.env.FAULT === "revoked" && !existsSync("proceed")) await Bun.sleep(5);
          result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
        } else if (method === "tools/list") {
          result = { tools: [{ name: "append", inputSchema: { type: "object" } }] };
        } else if (method === "tools/call") {
          appendFileSync("count", "x");
          if (process.env.FAULT === "exit" && !existsSync("proceed")) process.exit(17);
          result = { content: [{ type: "text", text: "done" }] };
        }
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      }
    `],
  }, home, lifetime.signal, { turn: () => valid ? turn.signal : AbortSignal.abort() });
  const [local, upstream] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  const invoke = () => client.callTool({ name: "append", arguments: {} });
  const count = (file: string) => existsSync(join(home, file)) ? readFileSync(join(home, file), "utf8").length : 0;
  try {
    await proxy.instance.connect(local);
    await client.connect(upstream);
    const pending = invoke().then(r => r.isError === true, () => true);
    await until("MCP initializing", () => existsSync(join(home, "ready")));
    if (fault === "revoked") {
      valid = false;
      writeFileSync(join(home, "proceed"), "");
    }
    expect(await pending).toBeTrue();
    expect(count("started")).toBe(1);
    expect(count("count")).toBe(fault === "exit" ? 1 : 0);
    valid = true;
    writeFileSync(join(home, "proceed"), "");
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["append"]);
    expect(count("started")).toBe(fault === "exit" ? 2 : 1);
    expect(count("count")).toBe(fault === "exit" ? 1 : 0);
    expect((await invoke()).content).toEqual([{ type: "text", text: "done" }]);
    expect(count("count")).toBe(fault === "exit" ? 2 : 1);
  } finally {
    lifetime.abort();
    await client.close();
    await proxy.instance.close();
    rmSync(home, { force: true, recursive: true });
  }
}, 10000);

test("parallel calls on one HTTP session keep independent grants across awaits", async () => {
  const lifetime = new AbortController(), gateway = mcpGateway(lifetime.signal);
  const first = new AbortController(), second = new AbortController();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let issued = 0;
  const route = gateway.expose(gateway.port, () => {
    const server = new McpServer({ name: "fixture", version: "1" });
    server.registerTool("probe", {}, async () => {
      const original = gateway.currentTurn();
      if (original === first.signal) { entered.resolve(); await finish.promise; }
      const current = gateway.currentTurn();
      const text = current !== original ? "changed" : current.aborted ? "stopped" : current === second.signal ? "active" : "unknown";
      return { content: [{ type: "text", text }] };
    });
    return server;
  }, async method => {
    if (method !== "tools/call") return true;
    const grant = ++issued === 1 ? first : second;
    return () => grant.signal;
  });
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(route.url), { requestInit: { headers: route.http_headers } });
  try {
    await client.connect(transport);
    const a = client.callTool({ name: "probe" });
    await entered.promise;
    first.abort();
    const b = await client.callTool({ name: "probe" });
    expect(b.content).toEqual([{ type: "text", text: "active" }]);
    finish.resolve();
    expect((await a).content).toEqual([{ type: "text", text: "stopped" }]);
    expect(issued).toBe(2);
    expect(gateway.currentTurn().aborted).toBeTrue();
  } finally {
    finish.resolve();
    lifetime.abort();
    await client.close();
  }
});
