import { consumePolicy, isDelegationTool, policy, restrictedTools } from "../session-policy";
import { createHash } from "node:crypto";
import { printInstructionCheck, projectInstructions } from "../instructions";
import { linkState } from "../connections";
import { autoNotification, GrokReview, hookSchema } from "../grok/review";
import { grokProfile, requireGrok } from "../grok/capabilities";
import { accountModel, accountOptions, requireDsh } from "../dsh/account";
import { category, logEvent } from "../logs";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  AgentApp, ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError,
  type SessionConfigOption, type AgentConnection, type ClientConnection, type SetSessionConfigOptionResponse, type NewSessionResponse, type LoadSessionResponse, type McpServer, type NewSessionRequest, type RequestPermissionRequest,
} from "@agentclientprotocol/sdk";
import { hasRunningCommands, killAll, localTools } from "../claude/tools";
import { bridge } from "../mcp/bridge";
import { mcpGateway } from "../mcp/gateway";
import { replayBarrier, type Reattachment } from "../channel";
import { connectRelay } from "../relay";
import { checkVersion, parseVersion } from "../compatibility";
import { summaries } from "../history";
import { automatic, modeOption, workerMode, workerModes, type WorkerMode } from "./permissions";
import { QuotaNotice } from "./quota";
import { nodeId } from "../platform";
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
    : { type: server.type, url: server.url, headers: pairs(server.headers) }, process.cwd(), signal, { turn }).instance;
}

class Session {
  ready = false;
  clientInstructions?: string;
  turn?: AbortController;
  get active() { return this.turn && !this.turn.signal.aborted; }
  first = true;
  options: SessionConfigOption[] = [];
  turnId = "";
  text = "";
  notice?: QuotaNotice;
  approved: { title: string; input: unknown }[] = [];
  grokReview?: GrokReview;
  switching = false;
  constructor(readonly id: string, readonly agent: ClientConnection["agent"], public mode: WorkerMode,
    readonly request: NewSessionRequest, readonly attachment: Reattachment) {}
}

export async function serve(backend: "grok" | "dsh", host: string, doctor: boolean, initial: WorkerMode = "auto") {
  consumePolicy();
  const dsh = backend === "dsh";
  const name = dsh ? "DSH" : "Grok";
  const login = dsh ? "dsh web" : "grok login";
  const unknown = "unknown " + name + " session or wrong worker directory";
  const controller = new AbortController();
  const { signal } = controller;
  const cwd = process.cwd();
  const worker = nodeId();
  const sessions = new Sessions(backend, host, cwd);
  const directory = ".cli-remote/" + backend + "/" + basename(sessions.dir);
  const live = new Map<string, Session>();
  // Another ACP client can resume this exact session and change its mode
  // while the first client is waiting for the model or for human approval.
  // Never adopt a different permission level implicitly in either direction.
  function permissionsMatch(s: Session) {
    try { return sessions.owns(s.id) && (sessions.metadata(s.id).mode ?? "auto") === s.mode; }
    catch { return false; }
  }
  let client: AgentConnection | undefined;
  function stop(error?: Error) {
    if (signal.aborted) return;
    if (error) {
      if (!doctor) linkState("failed", 0, error.message.endsWith("handshake timed out") ? "timeout" : undefined);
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
    // Bind the MCP routes, review token and pending requests to one relay.
    // A missing instance retires only that relay, never another Grok session.
    async function launch(secondary = false) {
      const controller = new AbortController();
      const lifetime = AbortSignal.any([signal, controller.signal]);
      const attachment: Reattachment = {};
      const gateway = mcpGateway(lifetime, sessions.present);
      const fail = (error: Error) => {
        if (!client || !attachment.missing) return stop(error);
        for (const s of live.values()) if (s.attachment === attachment) s.turn?.abort();
        controller.abort();
      };
      try {
        const link = await connectRelay([...rsh(false), "-o", "BatchMode=yes", "-T", host],
          { mcp: gateway.port }, lifetime, fail, { backend, cwd: directory, secondary, reattachment: attachment });
        return { link, lifetime, controller, attachment, gateway, secondary };
      } catch (error) { controller.abort(); throw error; }
    }
    const first = await launch();
    const relay = first.link;
    const reviewer = !dsh ? "grok" : relay.autoReview ? "dsh" : "worker";
    // Reject known invalid requests before asking for user approval. The MCP
    // bridge independently checks the actual call, even in full-access mode.
    const team = policy && restrictedTools(policy.delegation);
    function permitsTeamTool(title: string, input: unknown) {
      if (!policy || !team) return true;
      const tool = /^worker_([a-zA-Z0-9-]+)__(.+)$/.exec(title);
      if (!tool) return true;
      if (tool[1] !== policy.delegation.server.replaceAll("_", "-")) return !isDelegationTool(tool[2]!);
      return !!team.resolve(tool[2]!, input);
    }
    // A missing/failed official verdict must never fall through to a local rule.
    let reviewerReady = false;
    async function review(body: unknown) {
      if (!body || typeof body !== "object") return {};
      const { op, id, turn, title, input } = body as Record<string, unknown>;
      if (op === "ready") { reviewerReady = true; return {}; }
      const s = typeof id === "string" && live.get(id);
      if (!s || !s.active || s.mode !== "auto" || !reviewerReady || !permissionsMatch(s)) return {};
      if (op === "mode") return { turn: s.turnId };
      if (turn !== s.turnId || (op !== "ask" && op !== "allow") ||
          typeof title !== "string" || !/^worker(?:_[a-zA-Z0-9-]+)?__/.test(title)) return {};
      if (!permitsTeamTool(title, input)) return {};
      if (op === "ask" && !await ask(s, title, input)) return {};
      if (!s.active || turn !== s.turnId) return {};
      s.approved.push({ title, input });
      return { approved: true };
    }
    function configure(s: Session, options: SessionConfigOption[]) {
      s.options = dsh ? accountOptions(options) : options.filter(o => ["model", "reasoning_effort"].includes(o.id));
      return [...s.options, modeOption(s.mode, reviewer)];
    }
    const center = relay.cwd;
    if (!center?.endsWith("/" + directory)) throw new Error(name + " workspace mismatch");
    const cancelled = { outcome: { outcome: "cancelled" as const } };
    let pendingApprovals = 0;
    async function permission(p: RequestPermissionRequest) {
      const session = live.get(p.sessionId);
      if (!client || !session?.active) return cancelled;
      const options = p.options.filter(o => o.kind === "allow_once" || o.kind === "reject_once");
      if (!options.some(o => o.kind === "allow_once")) return cancelled;
      pendingApprovals++;
      const answer = await client.client.request("session/request_permission", {
        sessionId: p.sessionId, toolCall: p.toolCall, options,
      }, { cancellationSignal: session.turn?.signal, stopWaitingOnCancel: true }).catch(() => cancelled)
        .finally(() => { pendingApprovals--; });
      const outcome = answer.outcome;
      if (session.active && outcome.outcome === "selected" && permissionsMatch(session) &&
          options.some(o => o.optionId === outcome.optionId && o.kind === "allow_once")) return answer;
      return cancelled;
    }
    async function ask(session: Session, title: string, input: unknown) {
      const answer = await permission({
        sessionId: session.id,
        toolCall: { toolCallId: crypto.randomUUID(), title, rawInput: input },
        options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" },
          { optionId: "no", name: "Deny", kind: "reject_once" }],
      });
      return answer.outcome.outcome === "selected";
    }
    async function connect(transport: Awaited<ReturnType<typeof launch>>) {
      const { link, lifetime, gateway } = transport;
      if (link.autoReview !== relay.autoReview) throw new Error(name + " review configuration changed");
      if (reviewer === "dsh") {
        reviewerReady = false;
        gateway.onReview(link.reviewSecret, review);
      }
      if (!center || link.cwd !== center) throw new Error(name + " workspace mismatch");
      const remote = new ClientApp();
      remote.onRequest("session/request_permission", async ({ params }) => {
        const s = live.get(params.sessionId);
        if (!s?.active || s.agent !== agent || !permissionsMatch(s)) return cancelled;
        const title = params.toolCall.title?.replace(/^mcp__/, "") ?? "";
        const raw = params.toolCall.rawInput as { tool_input?: unknown; tool_name?: string } | undefined;
        const input = raw?.tool_input ?? raw;
        s.grokReview?.manual(params.toolCall.toolCallId, title, input);
        if (!permitsTeamTool(title, raw?.tool_name ? raw.tool_input : input)) {
          // Grok can end the turn on denial. Surface the reason on the call
          // instead of leaving only a generic cancellation, and never retry.
          await client?.client.notify("session/update", { sessionId: s.id, update: {
            sessionUpdate: "tool_call_update", toolCallId: params.toolCall.toolCallId, status: "failed",
            content: [{ type: "content", content: { type: "text",
              text: "Workspace team policy blocked this call. Only the lead can delegate to a configured role via Paseo." } }],
          } });
          const deny = params.options.find(o => o.kind === "reject_once");
          return deny ? { outcome: { outcome: "selected" as const, optionId: deny.optionId } } : cancelled;
        }
        if (!/^worker(?:_[a-zA-Z0-9-]+)?__/.test(title)) return cancelled;
        const turn = s.turn;
        const allow = params.options.find(o => o.kind === "allow_once");
        // Apply rules again at execution time, even if the upstream requested permission.
        if (allow && automatic(s.mode, cwd, title, input, reviewer)) {
          return { outcome: { outcome: "selected" as const, optionId: allow.optionId } };
        }
        const answer = await permission(params);
        if (answer.outcome.outcome === "selected" && s.active && s.turn === turn) {
          s.approved.push({ title, input });
        }
        return answer;
      });
      remote.onNotification("session/update", async ({ params }) => {
        if (live.get(params.sessionId)?.agent !== agent || params.update.sessionUpdate === "available_commands_update" ||
            !sessions.owns(params.sessionId)) return;
        const update = params.update;
        const s = live.get(params.sessionId)!;
        if (update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")) {
          s.grokReview?.finish(update.toolCallId);
        }
        if (dsh && s.active && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          s.text += update.content.text;
        }
        if (update.sessionUpdate === "current_mode_update") return;
        if (update.sessionUpdate === "config_option_update") {
          try { update.configOptions = configure(s, update.configOptions); }
          catch { return stop(new Error("DSH account model unavailable")); }
        }
        if (s.notice) s.notice.update(update);
        else await client?.client.notify("session/update", { sessionId: params.sessionId, update });
      });
      if (!dsh) remote.onNotification(autoNotification, hookSchema, ({ params }) => {
        const s = live.get(params.sessionId);
        if (s?.active && s.agent === agent) s.grokReview?.observe(params);
      });
      remote.onNotification("*", () => {});
      const connection = remote.connect(stream(link.stdin, link.stdout));
      lifetime.addEventListener("abort", () => connection.close(), { once: true });
      const agent = connection.agent;
      const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      if (dsh) requireDsh(init);
      else requireGrok(init, center);
      const version = dsh ? link.version : init._meta?.agentVersion;
      checkVersion(backend, parseVersion(version));
      return { ...transport, agent, init, version };
    }
    let primary = await connect(first);
    const { init, version } = primary;
    let primaryInUse = false;
    // An aborted turn is busy until its request settles.
    let operations = 0;
    const extraRelays = new Set<() => boolean>();
    const idle = () => operations === 0 && !hasRunningCommands() &&
      [...extraRelays].every(canDrain => canDrain()) &&
      [...live.values()].every(s => s.ready && !s.turn && !s.switching);
    const track = (link: typeof relay) =>
      link.drainWhenIdle(idle, stop, () => pendingApprovals ? "approval" : idle() ? "idle" : "running");
    if (!doctor) track(relay);
    if (!doctor) { clearTimeout(timer); linkState("connected"); }

    function check(p: { cwd?: string | null; additionalDirectories?: string[] }) {
      if ((p.cwd != null && p.cwd !== cwd) || p.additionalDirectories?.length) invalid(unknown);
    }
    type Peer = typeof primary;
    let replacing: Promise<Peer> | undefined;
    async function replace(secondary: boolean) {
      const transport = await launch(secondary);
      try {
        const peer = await connect(transport);
        if (secondary) {
          extraRelays.add(peer.link.canDrain);
          peer.lifetime.addEventListener("abort", () => extraRelays.delete(peer.link.canDrain), { once: true });
        } else {
          track(peer.link);
          primary = peer;
          primaryInUse = true;
        }
        return peer;
      } catch (error) { transport.controller.abort(); throw error; }
    }
    async function acquire() {
      while (primary.attachment.pending) await primary.attachment.pending.promise;
      if (primary.attachment.missing) {
        if (!replacing) {
          replacing = replace(false).finally(() => { replacing = undefined; });
          return replacing;
        }
        await replacing;
      }
      // Grok broadcasts mode changes. Each resident session needs its own process.
      if (!dsh && primaryInUse) return replace(true);
      primaryInUse = true;
      return primary;
    }
    type Restore = ReturnType<typeof replayBarrier> & { error?: unknown };
    const restoring = new Map<string, Restore>();
    async function current(id: string, signal?: AbortSignal) {
      const session = live.get(id);
      if (!session?.ready) return invalid(unknown);
      while (session.attachment.pending) {
        await session.attachment.pending.wait(signal);
        signal?.throwIfAborted();
      }
      if (!permissionsMatch(session)) return invalid(unknown);
      if (!session.attachment.missing) return session;
      if (session.turn || session.switching) return invalid(name + " request interrupted. Input was not resent.");
      if (!restoring.has(id)) {
        // The load belongs to this session. Cancelling the prompt must
        // unlink only its waiter, leaving one restore for subsequent callers.
        const load: Restore = replayBarrier();
        restoring.set(id, load);
        void open(session.request, id, false, session)
          .catch(error => { load.error = error; })
          .finally(() => { restoring.delete(id); load.resolve(); });
      }
      const load = restoring.get(id)!;
      await load.wait(signal);
      signal?.throwIfAborted();
      if (load.error) throw load.error;
      const restored = live.get(id);
      if (!restored?.ready || restored.attachment.missing || !permissionsMatch(restored)) return invalid(unknown);
      return restored;
    }
    async function open(p: NewSessionRequest, restore?: string, replay = false, previous?: Session) {
      check(p);
      const verify = () => {
        if (!sessions.present()) invalid(unknown);
        if (previous && (nodeId() !== worker || process.cwd() !== cwd)) invalid(unknown);
        if (restore !== undefined && (!sessions.owns(restore) || live.get(restore) !== previous)) invalid(unknown);
      };
      verify();
      const listed = Promise.withResolvers<void>();
      // A failed open may already have initialized worker MCPs. Revoke only
      // those routes, since other DSH sessions share the primary relay.
      const routes = new AbortController();
      let session: Session | undefined, peer: Peer | undefined;
      const names = new Set<string>();
      function expose(peer: Peer, name: string, spec?: McpServer): McpServer {
        if (!/^worker(?:_[a-zA-Z0-9-]+)?$/.test(name) || names.has(name)) return invalid("invalid or duplicate MCP name");
        names.add(name);
        const turn = peer.gateway.currentTurn;
        const route = peer.gateway.expose(peer.link.ports.mcp, s => spec ? external(spec, s, turn) : localTools(cwd, undefined, turn).instance,
          async (method, args) => {
            if (method === "tools/list" && !spec) listed.resolve();
            if (method !== "tools/call") return true;
            const s = session, signal = s?.turn?.signal;
            if (!s || !signal || signal.aborted || !s.ready || typeof args.name !== "string" || !permissionsMatch(s)) return false;
            const title = name + "__" + args.name;
            // Consume an approval at most once. Re-check only its validity
            // after queuing, without asking again or granting a later turn.
            const valid = () => s.turn?.signal === signal && !signal.aborted && s.ready &&
              !routes.signal.aborted && live.get(s.id) === s && permissionsMatch(s);
            const grant = () => valid() ? signal : AbortSignal.abort();
            const index = s.approved.findIndex(a => a.title === title && isDeepStrictEqual(a.input, args.arguments));
            if (index >= 0) {
              s.approved.splice(index, 1);
              return grant;
            }
            if (s.grokReview?.consume(title, args.arguments)) return grant;
            const allowed = () => automatic(s.mode, cwd, title, args.arguments, reviewer);
            if (allowed()) return () => valid() && allowed() ? signal : AbortSignal.abort();
            if (!permitsTeamTool(title, args.arguments)) return false;
            return await ask(s, title, args.arguments) && grant;
          }, routes.signal);
        return { type: "http", name, url: route.url,
          headers: Object.entries(route.http_headers).map(([name, value]) => ({ name, value })) };
      }
      operations++;
      try {
        peer = await acquire();
        const { agent, attachment } = peer;
        let mode = initial;
        if (restore) {
          verify();
          const saved = sessions.metadata(restore).mode;
          if (saved !== undefined && !workerModes.includes(saved)) return invalid(unknown);
          if (previous && saved && saved !== previous.mode) return invalid(unknown);
          mode = previous?.mode ?? saved ?? "auto";
          session = new Session(restore, agent, mode, p, attachment);
          // The original client already has the transcript. Keep the old
          // binding until load finishes so Grok replay cannot reach it.
          if (!previous) live.set(restore, session);
        }
        const mcpServers = [expose(peer, "worker")];
        for (const m of p.mcpServers) mcpServers.push(expose(peer, "worker_" + m.name.replaceAll("_", "-"), m));
        const params = { cwd: center, mcpServers, _meta: dsh ? undefined : grokProfile(instructions, mode === "auto") };
        const result = restore ? await agent.request<LoadSessionResponse>(dsh ? "session/resume" : "session/load", { ...params, sessionId: restore })
          : await agent.request<NewSessionResponse>("session/new", params);
        if (restore && result && "sessionId" in result && result.sessionId !== restore) return invalid(unknown);
        const id = restore ?? (result && "sessionId" in result ? result.sessionId : undefined);
        if (typeof id !== "string" || !/^[\w-]+$/.test(id) || (!restore && live.has(id))) return invalid(unknown);
        if (result && result._meta?.currentWorkingDirectory && result._meta.currentWorkingDirectory !== center) return invalid(unknown);
        const timeout = setTimeout(() => listed.reject(new Error(name + " did not connect to worker MCP")), 15_000);
        try { await listed.promise; } finally { clearTimeout(timeout); }
        session ??= new Session(id, agent, mode, p, attachment);
        const prompt = p._meta?.cliRemoteAppendPrompt;
        if (typeof prompt === "string" && prompt.trim()) session.clientInstructions = prompt;
        let configOptions = configure(session, result?.configOptions ?? []);
        if (previous) {
          for (const { id: configId, currentValue: value } of previous.options) {
            if (session.options.some(o => o.id === configId && o.currentValue === value)) continue;
            const changed = await agent.request<SetSessionConfigOptionResponse>("session/set_config_option", { sessionId: id, configId, value });
            configOptions = configure(session, changed.configOptions);
          }
          if (previous.options.some(old => !session?.options.some(o => o.id === old.id && o.currentValue === old.currentValue)))
            return invalid("could not restore session configuration");
          verify();
        }
        peer.lifetime.throwIfAborted();
        if (dsh && restore && replay) {
          for await (const update of sessions.history(id)) {
            if (!sessions.owns(id)) return invalid(unknown);
            await client?.client.notify("session/update", { sessionId: id, update });
          }
        }
        if (restore && !permissionsMatch(session)) return invalid(unknown);
        if (!doctor && !restore) sessions.create(id, mode);
        live.set(id, session);
        session.ready = true;
        if (!doctor) {
          peer.link.registerSession(id);
          if (!peer.secondary) linkState("connected");
        }
        return { sessionId: id, configOptions };
      } catch (error) {
        routes.abort();
        if (peer?.secondary) peer.controller.abort();
        if (restore && session && live.get(restore) === session) live.delete(restore);
        if (error instanceof RequestError && error.code === -32602) throw new RequestError(-32602, unknown);
        throw new RequestError(-32603, name + " session unavailable. Check " + login + " and worker MCP connectivity.");
      } finally { operations--; }
    }

    if (doctor) {
      await open({ cwd, mcpServers: [] });
      console.log(dsh ? "remote: DeepSeek Harness" : "remote: Grok Build", version, "via", host);
      console.log("transport: cli-remoted");
      printInstructionCheck(cwd, backend);
      console.log("worker MCP: connected,", cwd);
      if (dsh) {
        console.log("auto:", reviewer === "worker" ? "worker rules" : reviewerReady ? "DSH experimental auto review"
          : "DSH reviewer not confirmed, unreviewed calls require approval");
      } else {
        console.log("auto:", relay.autoReview ? "Grok native Auto bridge ready (review not run, mode checked per call)"
          : "Grok Auto bridge unavailable, manual approval required. Update the center daemon.");
      }
      return stop();
    }
    const app = new AgentApp();
    app.onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "cli-remote-" + backend, version: String(version ?? "unknown") },
      agentCapabilities: { _meta: { cliRemoteAppendPrompt: 1, ...(policy && { cliRemoteSessionPolicy: 1 }) },
        loadSession: true, sessionCapabilities: { list: {}, ...(dsh && { resume: {} }) },
        mcpCapabilities: { http: true, sse: true }, promptCapabilities: init.agentCapabilities?.promptCapabilities },
    }));
    app.onRequest("session/new", ({ params }) => open(params));
    app.onRequest("session/load", ({ params }) => open(params, params.sessionId, true));
    // Paseo reopens sessions through load. DSH resumes context without
    // replaying the transcript, and native clients can request resume directly.
    if (dsh) app.onRequest("session/resume", async ({ params }) => {
      const { configOptions } = await open({ ...params, mcpServers: params.mcpServers ?? [] }, params.sessionId);
      return { configOptions };
    });
    app.onRequest("session/list", ({ params }) => {
      check(params);
      if (!sessions.present()) return { sessions: [] };
      return { sessions: summaries(backend, sessions.dir, cwd).map(({ backend: _, ...row }) => row) };
    });
    async function select(s: Session, value: unknown) {
      if (s.turn) return invalid("change permissions between turns");
      if (s.switching) return invalid("permission change pending");
      let mode: WorkerMode;
      try { mode = workerMode(value); } catch { return invalid("unsupported permission mode"); }
      if (!dsh && (s.mode === "auto") !== (mode === "auto")) {
        s.switching = true;
        try {
          await s.agent.notify("_x.ai/yolo_mode_changed", {
            yolo_mode: false, auto_mode: mode === "auto", permission_mode: mode === "auto" ? "auto" : "ask",
          });
        } finally { s.switching = false; }
      }
      sessions.saveMetadata(s.id, { mode });
      s.mode = mode;
      return [...s.options, modeOption(s.mode, reviewer)];
    }
    app.onRequest("session/set_mode", async ({ params }) => {
      await select(await current(params.sessionId), params.modeId);
      return {};
    });
    app.onRequest("session/set_config_option", async ({ params }) => {
      const s = await current(params.sessionId);
      if (params.configId === "mode") return { configOptions: await select(s, params.value) };
      if (!["model", "reasoning_effort"].includes(params.configId)) return invalid("unsupported " + name + " setting");
      if (dsh && params.configId === "model" && !accountModel(params.value)) return invalid("DSH account model required");
      operations++;
      let result: SetSessionConfigOptionResponse;
      try {
        result = await s.agent.request<SetSessionConfigOptionResponse>("session/set_config_option", { sessionId: params.sessionId, configId: params.configId, value: params.value });
      } finally { operations--; }
      try { return { configOptions: configure(s, result.configOptions) }; }
      catch {
        stop(new Error("DSH account model unavailable"));
        return invalid("DSH account model unavailable");
      }
    });
    const waiting = new Map<string, AbortController>();
    app.onRequest("session/prompt", async ({ params }) => {
      const id = params.sessionId;
      if (waiting.has(id) || live.get(id)?.turn) return invalid(name + " turn already running");
      const turn = new AbortController();
      waiting.set(id, turn);
      let s: Session;
      try { s = await current(id, turn.signal); }
      catch (error) {
        if (turn.signal.aborted) return { stopReason: "cancelled" };
        throw error;
      }
      finally { waiting.delete(id); }
      if (turn.signal.aborted) return { stopReason: "cancelled" };
      if (s.switching) return invalid("permission change pending");
      if (!dsh && s.mode === "auto") s.grokReview = new GrokReview();
      s.turn = turn;
      s.notice = new QuotaNotice(update => {
        if (!sessions.owns(id)) return;
        void client?.client.notify("session/update", { sessionId: id, update }).catch(() => stop());
      });
      s.turnId = crypto.randomUUID();
      s.text = "";
      try {
        const prompt = [...params.prompt];
        let changed: string | null | undefined;
        const clientPrompt = s.first ? sessions.promptChange(s.id, s.clientInstructions) : undefined;
        if (s.first) {
          const { common } = projectInstructions(cwd);
          const previous = sessions.metadata(s.id).instructionHash;
          const hash = common ? createHash("sha256").update(common).digest("hex") : undefined;
          let context = instructions + " Worker project: " + cwd + "\n";
          if (hash !== previous) {
            if (previous) context += "Disregard previous worker AGENTS.md instructions. The current project rules replace them.\n";
            context += common ? "\n" + common + "\n" : "There are no current worker project rules.\n";
            changed = hash ?? null;
          }
          if (clientPrompt) context += "\n" + clientPrompt.text + "\n";
          if (policy) context += "\n" + policy.instructions + "\n";
          prompt.unshift({ type: "text", text: context });
        }
        const reply = await s.agent.request("session/prompt", { sessionId: s.id, prompt });
        if (!sessions.owns(s.id))
          throw new RequestError(-32603, name + " session changed. Input was not resent. Check the workspace before continuing.");
        s.first = s.first && reply.stopReason === "cancelled";
        if (reply.stopReason !== "cancelled") {
          const text = params.prompt.map(p => p.type === "text" ? p.text : "").join("\n").trim();
          const complete = reply.stopReason === "end_turn";
          try { sessions.finish(s.id, text, dsh ? s.text : undefined, complete ? changed : undefined, complete ? clientPrompt?.hash : undefined); }
          catch { console.error("cli-remote: could not update worker session history"); }
        }
        return { stopReason: reply.stopReason };
      } catch (error) {
        s.notice.finish(error);
        if (s.attachment.missing) throw new RequestError(-32603, name + " turn interrupted. Input was not resent. Check the workspace before continuing.");
        throw error;
      } finally {
        s.notice.finish();
        s.notice = undefined;
        s.turn.abort();
        s.turn = undefined;
        s.approved = [];
        s.grokReview = undefined;
        s.text = "";
      }
    });
    app.onNotification("session/cancel", async ({ params }) => {
      waiting.get(params.sessionId)?.abort();
      const s = live.get(params.sessionId);
      if (!s?.active) return;
      s.turn?.abort();
      await s.agent.notify("session/cancel", { sessionId: s.id });
    });
    client = app.connect(stream(process.stdout, process.stdin));
    await client.closed;
    stop();
  } catch (error) { stop(error instanceof RequestError ? new Error(name + " ACP failed. Check " + login + " on the center.") : error as Error); }
}
