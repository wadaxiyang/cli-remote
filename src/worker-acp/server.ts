import { linkState } from "../connections";
import { grokProfile, requireGrok } from "../grok/capabilities";
import { accountModel, accountOptions, requireDsh } from "../dsh/account";
import { category, logEvent } from "../logs";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AgentApp, ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type AgentConnection, type SetSessionConfigOptionResponse, type NewSessionResponse, type LoadSessionResponse, type McpServer, type NewSessionRequest, type RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import { killAll, localTools } from "../claude/tools";
import { bridge } from "../mcp/bridge";
import { mcpGateway } from "../mcp/gateway";
import { connectRelay } from "../relay";
import { checkVersion, parseVersion } from "../compatibility";
import { Sessions } from "../sessions";
import { rsh } from "../ssh";

const stream = (output: Writable, input: Readable) =>
  ndJsonStream(Writable.toWeb(output), Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>);
const invalid = (message: string): never => { throw new RequestError(-32602, message); };
const instructions = "The project lives on a remote worker. Use only MCP server worker (Read, Write, Edit, Glob, Grep, Bash, NotebookEdit) and worker_* MCP servers for project work. Use relative paths from the worker project root. Local tools and the center working directory are unavailable.";

function external(server: McpServer, signal: AbortSignal, turn: () => AbortSignal) {
  const pairs = (items: { name: string; value: string }[]) => Object.fromEntries(items.map(i => [i.name, i.value]));
  return bridge(server.name, "command" in server
    ? { type: "stdio", command: server.command, args: server.args, env: pairs(server.env) }
    : { type: server.type, url: server.url, headers: pairs(server.headers) }, process.cwd(), signal, turn).instance;
}

class Session {
  ready = false;
  turn?: AbortController;
  get active() { return this.turn && !this.turn.signal.aborted; }
  first = true;
  approved: { title: string; input: unknown }[] = [];
  constructor(readonly id: string) {}
}

export async function serve(backend: "grok" | "dsh", host: string, doctor: boolean) {
  const dsh = backend === "dsh";
  const name = dsh ? "DSH" : "Grok";
  const login = dsh ? "dsh web" : "grok login";
  const unknown = "unknown " + name + " session or wrong worker directory";
  const controller = new AbortController();
  const { signal } = controller;
  const cwd = process.cwd();
  const sessions = new Sessions(backend, host, cwd);
  const directory = ".cli-remote/" + backend + "/" + basename(sessions.dir);
  const live = new Map<string, Session>();
  const gateway = mcpGateway(signal);
  let client: AgentConnection | undefined;
  function stop(error?: Error) {
    if (signal.aborted) return;
    if (error) {
      if (!doctor) linkState("failed");
      logEvent(backend, "failed", category(error));
      console.error("cli-remote:", error.message);
      process.exitCode = 1;
    }
    clearTimeout(timer);
    for (const s of live.values()) s.turn?.abort();
    controller.abort();
    client?.close();
    killAll();
    process.stdin.pause();
  }
  const timer = setTimeout(() => stop(new Error(name + " handshake timed out")), 45_000);
  process.once("SIGTERM", () => stop()).once("SIGINT", () => stop());
  try {
    const relay = await connectRelay([...rsh(false), "-o", "BatchMode=yes", "-T", host],
      { mcp: gateway.port }, signal, stop, { backend, cwd: directory });
    const center = relay.cwd;
    if (!center?.endsWith("/" + directory)) throw new Error(name + " workspace mismatch");
    const remote = new ClientApp();
    const cancelled = { outcome: { outcome: "cancelled" as const } };
    async function permission(p: RequestPermissionRequest) {
      const session = live.get(p.sessionId);
      if (!client || !session?.active) return cancelled;
      const options = p.options.filter(o => o.kind === "allow_once" || o.kind === "reject_once");
      if (!options.some(o => o.kind === "allow_once")) return cancelled;
      const answer = await client.client.request("session/request_permission", {
        sessionId: p.sessionId, toolCall: p.toolCall, options,
      }, { cancellationSignal: session.turn?.signal, stopWaitingOnCancel: true }).catch(() => cancelled);
      const outcome = answer.outcome;
      if (session.active && outcome.outcome === "selected" &&
          options.some(o => o.optionId === outcome.optionId && o.kind === "allow_once")) return answer;
      return cancelled;
    }
    remote.onRequest("session/request_permission", async ({ params }) => {
      if (!params.toolCall.title || !/^(?:mcp__)?worker(?:_[a-zA-Z0-9-]+)?__/.test(params.toolCall.title)) return cancelled;
      const answer = await permission(params);
      if (answer.outcome.outcome === "selected" && params.toolCall.title) {
        const raw = params.toolCall.rawInput as { tool_input?: unknown } | undefined;
        live.get(params.sessionId)?.approved.push({ title: params.toolCall.title.replace(/^mcp__/, ""), input: raw?.tool_input ?? raw });
      }
      return answer;
    });
    remote.onNotification("session/update", async ({ params }) => {
      if (!live.has(params.sessionId) || params.update.sessionUpdate === "available_commands_update") return;
      const update = params.update;
      if (dsh && update.sessionUpdate === "config_option_update") {
        try { update.configOptions = accountOptions(update.configOptions); }
        catch { return stop(new Error("DSH account model unavailable")); }
      }
      await client?.client.notify("session/update", { sessionId: params.sessionId, update });
    });
    remote.onNotification("*", () => {});
    const connection = remote.connect(stream(relay.stdin, relay.stdout));
    signal.addEventListener("abort", () => connection.close(), { once: true });
    const agent = connection.agent;
    const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (dsh) requireDsh(init);
    else requireGrok(init, center);
    const version = dsh ? relay.version : init._meta?.agentVersion;
    checkVersion(backend, parseVersion(version));
    if (!doctor) { clearTimeout(timer); linkState("connected"); }

    function check(p: { cwd?: string | null; additionalDirectories?: string[] }) {
      if ((p.cwd != null && p.cwd !== cwd) || p.additionalDirectories?.length) invalid(unknown);
    }
    function current(id: string) {
      const session = live.get(id);
      if (!session?.ready) return invalid(unknown);
      return session;
    }
    async function open(p: NewSessionRequest, restore?: string) {
      check(p);
      if (restore !== undefined && (!sessions.owns(restore) || live.has(restore))) invalid(unknown);
      const listed = Promise.withResolvers<void>();
      let session: Session | undefined;
      if (restore) {
        session = new Session(restore);
        live.set(restore, session);
      }
      const names = new Set<string>();
      function expose(name: string, spec?: McpServer): McpServer {
        if (!/^worker(?:_[a-zA-Z0-9-]+)?$/.test(name) || names.has(name)) return invalid("invalid or duplicate MCP name");
        names.add(name);
        const turn = () => session?.turn?.signal ?? AbortSignal.abort();
        const route = gateway.expose(relay.ports.mcp, s => spec ? external(spec, s, turn) : localTools(cwd, undefined, turn).instance,
          async (method, args) => {
            if (method === "tools/list" && !spec) listed.resolve();
            if (method !== "tools/call") return true;
            if (!session?.active || !session.ready || typeof args.name !== "string") return false;
            const title = name + "__" + args.name;
            const index = session.approved.findIndex(a => a.title === title && isDeepStrictEqual(a.input, args.arguments));
            if (index >= 0) {
              session.approved.splice(index, 1);
              return true;
            }
            // A center-side saved permission cannot silently authorize a worker tool.
            const response = await permission({
              sessionId: session.id,
              toolCall: { toolCallId: crypto.randomUUID(), title, rawInput: args.arguments },
              options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" },
                { optionId: "no", name: "Deny", kind: "reject_once" }],
            });
            return response.outcome.outcome === "selected";
          });
        return { type: "http", name, url: route.url,
          headers: Object.entries(route.http_headers).map(([name, value]) => ({ name, value })) };
      }
      try {
        const mcpServers = [expose("worker"), ...p.mcpServers.map(m => expose("worker_" + m.name.replaceAll("_", "-"), m))];
        const params = { cwd: center, mcpServers, _meta: dsh ? undefined : grokProfile(instructions) };
        const result = restore ? await agent.request<LoadSessionResponse>(dsh ? "session/resume" : "session/load", { ...params, sessionId: restore })
          : await agent.request<NewSessionResponse>("session/new", params);
        const id = restore ?? (result && "sessionId" in result ? result.sessionId : undefined);
        if (typeof id !== "string" || !/^[\w-]+$/.test(id) || (!restore && live.has(id))) return invalid(unknown);
        if (result && result._meta?.currentWorkingDirectory && result._meta.currentWorkingDirectory !== center) return invalid(unknown);
        const timeout = setTimeout(() => listed.reject(new Error(name + " did not connect to worker MCP")), 15_000);
        try { await listed.promise; } finally { clearTimeout(timeout); }
        const configOptions = dsh ? accountOptions(result?.configOptions ?? [])
          : result?.configOptions?.filter(o => ["model", "reasoning_effort"].includes(o.id));
        session ??= new Session(id);
        if (!doctor && !restore) sessions.record(id, { created: new Date().toISOString() });
        live.set(id, session);
        session.ready = true;
        return { sessionId: id, configOptions };
      } catch (error) {
        if (restore) live.delete(restore);
        if (error instanceof RequestError && error.code === -32602) throw new RequestError(-32602, unknown);
        throw new RequestError(-32603, name + " session unavailable. Check " + login + " and worker MCP connectivity.");
      }
    }

    if (doctor) {
      await open({ cwd, mcpServers: [] });
      console.log(dsh ? "remote: DeepSeek Harness" : "remote: Grok Build", version, "via", host);
      console.log("transport: cli-remoted");
      console.log("worker MCP: connected,", cwd);
      return stop();
    }
    const app = new AgentApp();
    app.onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "cli-remote-" + backend, version: String(version ?? "unknown") },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, ...(dsh && { resume: {} }) },
        mcpCapabilities: { http: true, sse: true }, promptCapabilities: init.agentCapabilities?.promptCapabilities },
    }));
    app.onRequest("session/new", ({ params }) => open(params));
    app.onRequest("session/load", ({ params }) => open(params, params.sessionId));
    // Paseo reopens sessions through load. DSH resumes context without
    // replaying the transcript, and native clients can request resume directly.
    if (dsh) app.onRequest("session/resume", async ({ params }) => {
      const { configOptions } = await open({ ...params, mcpServers: params.mcpServers ?? [] }, params.sessionId);
      return { configOptions };
    });
    app.onRequest("session/list", ({ params }) => {
      check(params);
      return { sessions: sessions.ids().map(sessionId => ({ sessionId, cwd })) };
    });
    app.onRequest("session/set_config_option", async ({ params }) => {
      current(params.sessionId);
      if (!["model", "reasoning_effort"].includes(params.configId)) return invalid("unsupported " + name + " setting");
      if (dsh && params.configId === "model" && !accountModel(params.value)) return invalid("DSH account model required");
      const result = await agent.request<SetSessionConfigOptionResponse>("session/set_config_option", { sessionId: params.sessionId, configId: params.configId, value: params.value });
      if (!dsh) return result;
      try { return { configOptions: accountOptions(result.configOptions) }; }
      catch {
        stop(new Error("DSH account model unavailable"));
        return invalid("DSH account model unavailable");
      }
    });
    app.onRequest("session/prompt", async ({ params }) => {
      const s = current(params.sessionId);
      if (s.turn) return invalid(name + " turn already running");
      s.turn = new AbortController();
      const prompt = [...params.prompt];
      if (s.first) prompt.unshift({ type: "text", text: instructions + " Worker project: " + cwd + "\n" });
      s.first = false;
      try {
        const reply = await agent.request("session/prompt", { sessionId: s.id, prompt });
        return { stopReason: reply.stopReason };
      } finally { s.turn.abort(); s.turn = undefined; s.approved = []; }
    });
    app.onNotification("session/cancel", async ({ params }) => {
      const s = live.get(params.sessionId);
      if (!s?.active) return;
      s.turn?.abort();
      await agent.notify("session/cancel", { sessionId: s.id });
    });
    client = app.connect(stream(process.stdout, process.stdin));
    await client.closed;
    stop();
  } catch (error) { stop(error instanceof RequestError ? new Error(name + " ACP failed. Check " + login + " on the center.") : error as Error); }
}
