import { isDelegationTool, policy, restrictedTools } from "../session-policy";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { LocalOAuth, type OAuthOptions } from "./oauth";

export type Remote = Exclude<McpServerConfig, { type: "sdk" }>;
const logins = new Map<string, LocalOAuth>();
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });

function transport(config: Remote, cwd: string, authProvider?: LocalOAuth) {
  if (config.type === "http") return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers }, authProvider });
  if (config.type === "sse") return new SSEClientTransport(new URL(config.url), { requestInit: { headers: config.headers }, authProvider });
  return new StdioClientTransport({ command: config.command, args: config.args, env: { ...(process.env as Record<string, string>), ...config.env }, cwd, stderr: "inherit" });
}

type Checks = { turn?: () => AbortSignal; checkWorkspace?: () => void };

export function bridge(name: string, config: Remote, cwd: string, signal?: AbortSignal,
  { turn, checkWorkspace }: Checks = {}) {
  const restricted = policy?.delegation.server === name ? restrictedTools(policy.delegation) : undefined;
  const auth = !restricted && (config.type === "http" || config.type === "sse")
    ? logins.get(config.url) ?? logins.set(config.url, new LocalOAuth(config.url, (config as { oauth?: OAuthOptions }).oauth)).get(config.url)
    : undefined;
  let client: Promise<Client> | undefined;
  let unauthorized: StreamableHTTPClientTransport | SSEClientTransport | undefined;

  const start = async (closed: () => void) => {
    signal?.throwIfAborted();
    const c = new Client({ name: "cli-remote", version: "1.0.0" }), t = transport(config, cwd, auth);
    // The stdio process is already running while initialize is outstanding.
    const close = () => { void c.close().catch(() => {}); };
    signal?.addEventListener("abort", close, { once: true });
    c.onclose = () => {
      signal?.removeEventListener("abort", close);
      closed();
    };
    try {
      await c.connect(t, { signal });
      signal?.throwIfAborted();
    } catch (e) {
      signal?.removeEventListener("abort", close);
      if (e instanceof UnauthorizedError && !(t instanceof StdioClientTransport)) unauthorized = t;
      throw e;
    }
    return c;
  };
  const connect = () => {
    checkWorkspace?.();
    if (client) return client;
    // Only a subsequent request may start a replacement. A call whose
    // result was lost on close must never be sent to the new process.
    const closed = () => { if (client === attempt) client = undefined; };
    const attempt: Promise<Client> = start(closed).catch(e => {
      closed();
      if (e instanceof UnauthorizedError) throw e;
      throw new Error(`cli-remote could not reach the local MCP server ${name}: ${(e as Error).message}`);
    });
    return client = attempt;
  };

  const server = new McpServer({ name, version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  const authenticate = {
    name: "authenticate",
    description: `The ${name} MCP server needs the user's authorization before its tools are available. Call this to start it: it opens the authorization page in the user's browser and returns its URL.`,
    inputSchema: { type: "object" as const, properties: {} },
  };

  server.server.setRequestHandler(ListToolsRequestSchema, async (req) => {
    if (restricted) {
      if (!restricted.list.length) return { tools: [] };
      const tools = await (await connect()).listTools();
      if (!restricted.targets.every(name => tools.tools.some(tool => tool.name === name))) throw new Error("Delegation tool unavailable");
      return { tools: restricted.list };
    }
    try {
      const page = await (await connect()).listTools(req.params);
      return policy ? { ...page, tools: page.tools.filter(tool => !isDelegationTool(tool.name)) } : page;
    } catch (e) {
      if (e instanceof UnauthorizedError) return { tools: [authenticate] };
      throw e;
    }
  });

  server.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    // Cached or guessed tool names must obey the same policy as discovery.
    if (policy && !restricted && isDelegationTool(req.params.name))
      return text("External delegation is disabled for this workspace team.", true);
    const current = turn?.();
    current?.throwIfAborted();
    const check = () => {
      signal?.throwIfAborted();
      checkWorkspace?.();
      current?.throwIfAborted();
      turn?.().throwIfAborted();
    };
    if (req.params.name === authenticate.name && auth) {
      try {
        await connect();
        return text(`${name} is already authorized.`);
      } catch (e) {
        if (!(e instanceof UnauthorizedError)) throw e;
      }
      check();
      const login = auth.authorize((code) => unauthorized!.finishAuth(code));
      if (!login) return text(`${name} did not start an authorization. Try again in a new session.`, true);
      login.done.then(() => connect()).then(() => server.server.sendToolListChanged(), (e) => console.error(`cli-remote: authorizing ${name} failed: ${(e as Error).message}`));
      return text(`Opened ${login.url.href} in the user's browser. If it did not open, ask the user to open that URL. Once they approve, the tools of ${name} become available; wait for the user to say they are done before using them.`);
    }
    const callTool = async (params: Parameters<Client["callTool"]>[0]) => {
      check();
      const c = await connect();
      check();
      return c.callTool(params, undefined, { signal: current });
    };
    try {
      if (restricted) {
        const call = restricted.resolve(req.params.name, req.params.arguments);
        if (!call) return text("This session cannot delegate that task.", true);
        return await restricted.dispatch(call, callTool);
      }
      return await callTool(req.params);
    } catch (e) {
      if (!(e instanceof UnauthorizedError)) throw e;
      client?.then((c) => c.close()).catch(() => {});
      client = undefined;
      void server.server.sendToolListChanged().catch(() => {});
      if (restricted) return text("Team authorization expired. Reopen the session.", true);
      return text(`The authorization for ${name} has expired. Call mcp__${name}__authenticate to authorize again.`, true);
    }
  });

  const { timeout, alwaysLoad } = config as { timeout?: number; alwaysLoad?: boolean };
  return { type: "sdk" as const, name, instance: server, timeout, alwaysLoad };
}

/** Every server in the session's config runs locally, so every one is bridged. */
export const bridgeAll = (servers: Record<string, McpServerConfig> = {}, cwd: string, signal?: AbortSignal, checkWorkspace?: () => void) =>
  Object.fromEntries(Object.entries(servers).map(([name, config]) => [name, config.type === "sdk" ? config :
    bridge(name, config as Remote, cwd, signal, { checkWorkspace })]));
