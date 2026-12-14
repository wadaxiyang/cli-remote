import { randomBytes, randomUUID } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport as Http } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { bridge, type Remote } from "../mcp/bridge";

type Config = { command?: string; args?: string[]; env?: Record<string, string>; url?: string; http_headers?: Record<string, string> };
type Route = { name: string; config: Remote; secret: string };
type Session = { route: Route; transport: Http; controller: AbortController };

// Codex ACP normalizes stdio and HTTP into config.mcp_servers. Keep the
// original commands, environment and HTTP credentials on this worker.
export function mcpGateway(signal: AbortSignal) {
  const routes = new Map<string, Route>();
  const sessions = new Map<string, Session>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      const route = routes.get(new URL(request.url).pathname);
      if (!route || request.headers.get("x-cli-remote-token") !== route.secret) return new Response(null, { status: 403 });
      const id = request.headers.get("mcp-session-id");
      if (id) {
        const session = sessions.get(id);
        if (session?.route !== route) return new Response(null, { status: 404 });
        return session.transport.handleRequest(request);
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const controller = new AbortController();
      const transport = new Http({
        sessionIdGenerator: randomUUID, enableJsonResponse: true,
        onsessioninitialized(id) { sessions.set(id, { route, controller, transport }); },
        onsessionclosed(id) { sessions.delete(id); controller.abort(); },
      });
      const local = bridge(route.name, route.config, process.cwd(), controller.signal);
      await local.instance.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        if (!transport.sessionId) {
          controller.abort();
          await transport.close();
        }
      }
    },
    error() { return new Response("MCP request failed", { status: 500 }); },
  });
  signal.addEventListener("abort", () => {
    routes.clear();
    for (const { controller, transport } of sessions.values()) {
      controller.abort();
      void transport.close();
    }
    sessions.clear();
    server.stop(true);
  }, { once: true });

  function publish(servers: Record<string, Config>, remotePort: number) {
    return Object.fromEntries(Object.entries(servers).map(([name, spec]) => {
      let config: Remote;
      if (spec.command && !spec.url) config = { type: "stdio", command: spec.command, args: spec.args, env: spec.env };
      else if (spec.url && !spec.command && /^https?:\/\//.test(spec.url)) config = { type: "http", url: spec.url, headers: spec.http_headers };
      else throw new Error("unsupported MCP transport");
      const path = "/" + randomUUID(), secret = randomBytes(32).toString("hex");
      routes.set(path, { name, config, secret });
      return [name, { url: `http://127.0.0.1:${remotePort}${path}`, http_headers: { "x-cli-remote-token": secret } }];
    }));
  }
  return { port: server.port!, publish };
}
