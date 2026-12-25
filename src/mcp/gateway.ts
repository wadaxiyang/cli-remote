import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomUUID } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport as Http } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { bridge, type Remote } from "./bridge";

type Config = { command?: string; args?: string[]; env?: Record<string, string>; url?: string; http_headers?: Record<string, string> };
type Factory = (signal: AbortSignal) => { connect(transport: Http): Promise<void> };
// A guarded tools/call keeps its own revocable grant through the SDK's
// async dispatch. Parallel requests can share one HTTP session and tool name.
type Grant = () => AbortSignal;
type Guard = (method: string, params: Record<string, unknown>) => Promise<boolean | Grant>;
type Route = { create: Factory; secret: string; guard?: Guard; scope?: AbortSignal };
type Session = { route: Route; transport: Http; controller: AbortController };

// Codex ACP normalizes stdio and HTTP into config.mcp_servers. Keep the
// original commands, environment and HTTP credentials on this worker.
export function mcpGateway(signal: AbortSignal, present: () => boolean = () => true) {
  const checkWorkspace = () => {
    signal.throwIfAborted();
    if (!present()) throw new Error("worker workspace changed");
  };
  checkWorkspace();
  let review: { secret: string; handle: (body: unknown) => Promise<unknown> } | undefined;
  const calls = new AsyncLocalStorage<Grant>();
  const routes = new Map<string, Route>();
  const sessions = new Map<string, Session>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(request) {
      if (signal.aborted || !present()) return new Response(null, { status: 403 });
      const path = new URL(request.url).pathname;
      if (path === "/dsh-review" && review && request.method === "POST" &&
          request.headers.get("x-cli-remote-token") === review.secret) {
        return Response.json(await review.handle(await request.json()));
      }
      const route = routes.get(path);
      if (!route || request.headers.get("x-cli-remote-token") !== route.secret) return new Response(null, { status: 403 });
      const id = request.headers.get("mcp-session-id");
      if (id) {
        const session = sessions.get(id);
        if (session?.route !== route) return new Response(null, { status: 404 });
        let granted: boolean | Grant = true;
        if (route.guard && request.method === "POST") {
          const message = await request.clone().json() as { method: string; params?: Record<string, unknown> };
          granted = !!message.method && await route.guard(message.method, message.params ?? {});
          if (!granted) return new Response(null, { status: 403 });
        }
        if (session.controller.signal.aborted) return new Response(null, { status: 404 });
        if (!present()) return new Response(null, { status: 403 });
        if (typeof granted === "function") return calls.run(granted, () => session.transport.handleRequest(request));
        return session.transport.handleRequest(request);
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      if (route.guard) {
        const message = await request.clone().json() as { id?: string | number; method: string };
        // Newer MCP clients probe discovery before falling back to initialize.
        // A 403 signals an authorization failure, not an unsupported method.
        if (message.method === "server/discover") return Response.json({
          jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" },
        });
        if (message.method !== "initialize") return new Response(null, { status: 403 });
      }
      const controller = new AbortController();
      const lifetime = AbortSignal.any([signal, controller.signal, ...(route.scope ? [route.scope] : [])]);
      const transport = new Http({
        sessionIdGenerator: randomUUID, enableJsonResponse: true,
        onsessioninitialized(id) { if (!lifetime.aborted) sessions.set(id, { route, controller, transport }); },
        onsessionclosed(id) { sessions.delete(id); controller.abort(); },
      });
      try {
        lifetime.throwIfAborted();
        checkWorkspace();
        await route.create(lifetime).connect(transport);
        lifetime.throwIfAborted();
        return await transport.handleRequest(request);
      } finally {
        if (!transport.sessionId || lifetime.aborted) {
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

  function expose(remotePort: number, create: Factory, guard?: Guard, scope?: AbortSignal) {
    checkWorkspace();
    scope?.throwIfAborted();
    const path = "/" + randomUUID(), secret = randomBytes(32).toString("hex");
    const route = { create, secret, guard, scope };
    routes.set(path, route);
    scope?.addEventListener("abort", () => {
      routes.delete(path);
      for (const [id, session] of sessions) {
        if (session.route !== route) continue;
        sessions.delete(id);
        session.controller.abort();
        void session.transport.close();
      }
    }, { once: true });
    return { url: `http://127.0.0.1:${remotePort}${path}`, http_headers: { "x-cli-remote-token": secret } };
  }

  function publish(servers: Record<string, Config>, remotePort: number, scope?: AbortSignal) {
    return Object.fromEntries(Object.entries(servers).map(([name, spec]) => {
      let config: Remote;
      if (spec.command && !spec.url) config = { type: "stdio", command: spec.command, args: spec.args, env: spec.env };
      else if (spec.url && !spec.command && /^https?:\/\//.test(spec.url)) config = { type: "http", url: spec.url, headers: spec.http_headers };
      else throw new Error("unsupported MCP transport");
      return [name, expose(remotePort, signal => bridge(name, config, process.cwd(), signal, { checkWorkspace }).instance, undefined, scope)];
    }));
  }
  return { port: server.port!, publish, expose,
    currentTurn: () => calls.getStore()?.() ?? AbortSignal.abort(),
    onReview(secret: string, handle: (body: unknown) => Promise<unknown>) { review = { secret, handle }; },
  };
}
