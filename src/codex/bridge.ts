import { policy } from "../session-policy";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Frame } from "../wire";
import { checkVersion, parseVersion } from "../compatibility";
import { Sessions } from "../sessions";
import { AutoReviews } from "./reviews";
import { legacyThread } from "./legacy";

type Send = (message: Frame) => void;
type Id = NonNullable<Frame["id"]>;
type PromptChange = { hash: string; update?: string; turnId?: string };
const historyEvents = new Set(["thread/name/updated", "thread/status/changed", "thread/readState/changed",
  "thread/closed", "thread/archived", "thread/unarchived", "thread/deleted"]);

// One ACP process serves one project. Fail closed until both RPCs complete.
// App Server and the ACP adapter have separate initialization protocols.
export class Bridge {
  private get env() { return { environmentId: "work", cwd: this.sessions.cwd }; }
  private readonly add = randomUUID();
  private readonly info = randomUUID();
  private init?: Id;
  private reply?: Frame;
  private ready = false;
  private pending = new Map<Id, {
    method: string; threadId?: string; instructions?: string; routes?: AbortController;
    binding?: symbol; change?: PromptChange; completed?: Map<string, boolean>;
  }>();
  private routes = new Map<string, Set<AbortController>>();
  private promptChanges = new Map<string, PromptChange>();
  private verifying = new Map<Id, { frame: Frame; commit: () => boolean }>();
  private active = new Map<string, symbol>();
  private turns = new Map<string, string>();
  private reviews: AutoReviews;
  private requests = new Map<Id, { method: string; threadId?: string; turnId?: string; adapterId: string }>();

  get activity() {
    if (this.reviews.waiting) return "approval" as const;
    for (const { method } of this.requests.values()) if (/approval/i.test(method)) return "approval" as const;
    return this.idle ? "idle" as const : "running" as const;
  }

  get idle() {
    return this.ready && !this.verifying.size && !this.pending.size && !this.requests.size && !this.turns.size;
  }

  constructor(
    private sessions: Sessions,
    private channel: { reviews?: AutoReviews; retries?: import("./retry").CodexRetries; url: string; token: string; registerSession?: (id: string) => void; publish?: (servers: Record<string, any>, scope: AbortSignal) => object },
    private remote: Send,
    private client: Send,
    private fail: (e: Error) => void,
    private connected: () => void,
  ) { this.reviews = channel.reviews ?? new AutoReviews(); }

  private release(threadId: string) {
    if (!this.active.delete(threadId)) return;
    for (const routes of this.routes.get(threadId) ?? []) routes.abort();
    this.routes.delete(threadId);
    this.promptChanges.delete(threadId);
    for (const [id, request] of this.requests) {
      if (request.threadId === threadId) this.requests.delete(id);
    }
    // The bridge will no longer receive completion events for this thread.
    // Clear local activity only. Never synthesize a reply to either peer.
    for (const [id, owner] of this.turns) {
      if (owner !== threadId) continue;
      this.turns.delete(id);
      const params = { threadId, turn: { id } };
      this.reviews.observe("turn/completed", params);
      this.channel.retries?.observe("turn/completed", params);
    }
  }

  private completeChange(threadId: string, turnId: string, delivered: boolean) {
    const change = this.promptChanges.get(threadId);
    if (!change || change.turnId !== turnId) return;
    delete change.turnId;
    if (!delivered) return;
    this.sessions.saveMetadata(threadId, { clientPromptHash: change.hash });
    this.promptChanges.delete(threadId);
  }

  fromClient = (frame: Frame) => {
    if (this.ready && !this.sessions.present()) return this.fail(new Error("Codex workspace changed"));
    const { method, id, params: p = {} } = frame;
    if (!method) {
      // A resolved or cancelled approval may still receive a late reply.
      // A reused server ID must never deliver it to the replacement request.
      if (id == null) return;
      for (const [serverId, request] of this.requests) {
        if (request.adapterId !== id) continue;
        this.requests.delete(serverId);
        if (request.threadId && !this.sessions.owns(request.threadId)) return this.fail(new Error("Codex workspace changed"));
        return this.remote({ ...frame, id: serverId });
      }
      return;
    }
    if (id != null && (this.pending.has(id) || [...this.verifying.values()].some(v => v.frame.id === id)))
      return this.fail(new Error("duplicate adapter request"));
    const reject = (message: string) => {
      if (id != null) this.client({ id, error: { code: -32602, message } });
    };
    if (method === "initialize" && this.init == null && id != null) {
      this.init = id;
      p.capabilities = { ...p.capabilities, experimentalApi: true };
      return this.remote({ ...frame, params: p });
    }
    if (method === "initialized") return; // sent by this bridge during registration
    if (!this.ready) return reject("work environment not ready");
    // Global search cannot be constrained to includedThreadIds in 0.178.
    if (/^(environment\/|command\/|fs\/|account\/(login|logout)|config\/(value|batchWrite)|thread\/(fork|environment\/|delete|archive|unarchive|search($|\/)))/.test(method)) {
      return reject("operation not supported on remote host");
    }
    if (["thread/start", "thread/resume", "turn/start"].includes(method) && p.cwd && p.cwd !== this.sessions.cwd)
      return reject("wrong workspace");
    if ((method === "thread/start" || method === "thread/resume") && (p.path || p.history || p.ephemeral))
      return reject("unsupported thread source");
    if (p.threadId && !this.sessions.owns(p.threadId)) {
      if (this.active.has(p.threadId)) return this.fail(new Error("Codex workspace changed"));
      if (method === "thread/resume" && id != null && typeof p.threadId === "string") {
        let commit;
        try { commit = legacyThread(this.sessions, p.threadId); }
        catch { return reject("invalid legacy workspace thread"); }
        if (commit) {
          const check = randomUUID();
          this.verifying.set(check, { frame, commit });
          return this.remote({ id: check, method: "thread/list", params: {
            includedThreadIds: [p.threadId], cwd: this.sessions.cwd, archived: false, modelProviders: [],
          } });
        }
      }
      return reject("unknown workspace thread");
    }
    if (method === "thread/list") {
      const ids = this.sessions.ids();
      if (!ids.length) return this.client({ id, result: { data: [], nextCursor: null } });
      p.includedThreadIds = ids;
    }
    let routes: AbortController | undefined;
    if (method === "thread/start" || method === "thread/resume") {
      if (id == null) return;
      if (method === "thread/resume" && !this.sessions.owns(p.threadId)) return reject("unknown workspace thread");
      // Bind the budget to this thread only, including later mode changes.
      p.config ??= {};
      p.config.auto_review = { ...p.config.auto_review, timeout_ms: this.reviews.timeoutMs };
      if (policy) {
        p.developerInstructions = [p.developerInstructions, policy.instructions].filter(Boolean).join("\n\n");
        p.config.features = { ...p.config.features, multi_agent: false, multi_agent_v2: false };
      }
      if (p.config?.mcp_servers && Object.keys(p.config.mcp_servers).length) {
        if (!this.channel.publish) return reject("worker MCP unavailable");
        routes = new AbortController();
        try { p.config.mcp_servers = this.channel.publish(p.config.mcp_servers, routes.signal); }
        catch { routes.abort(); return reject("unsupported MCP configuration"); }
      }
      // The adapter trusts the selected directory locally. Don't transfer that
      // trust decision to a path with the same spelling on the SSH host.
      delete p.config.projects;
      if (method === "thread/start") p.environments = [this.env];
    }
    if (method.startsWith("turn/")) {
      if (!this.active.has(p.threadId)) return reject("thread not loaded");
      const owner = this.turns.get(p.turnId ?? p.expectedTurnId);
      if (owner && owner !== p.threadId) return reject("wrong turn");
    }
    if (method === "turn/start") {
      p.environments = [this.env];
      const update = this.promptChanges.get(p.threadId)?.update;
      if (update) p.additionalContext = { ...p.additionalContext,
        paseo_instructions: { kind: "application", value: update } };
    }
    if (id != null) {
      const instructions = process.env.PASEO_AGENT_ID && !policy && (method === "thread/start" || method === "thread/resume")
        ? p.developerInstructions : undefined;
      this.pending.set(id, { method, threadId: p.threadId, instructions, routes, binding: this.active.get(p.threadId),
        change: method === "turn/start" ? this.promptChanges.get(p.threadId) : undefined });
    }
    this.remote(frame.params ? frame : { ...frame, params: p });
  };

  fromServer = (frame: Frame) => {
    if (this.ready && !this.sessions.present()) return this.fail(new Error("Codex workspace changed"));
    const { id, method, params: p = {}, result } = frame;
    if (method && id != null && this.requests.delete(id))
      return this.fail(new Error("duplicate App Server request"));
    if (!method && id != null) {
      const check = this.verifying.get(id);
      if (check) {
        this.verifying.delete(id);
        const thread = result?.data?.[0];
        const reject = (message: string) => this.client({ id: check.frame.id, error: { code: -32602, message } });
        if (frame.error || !Array.isArray(result?.data) || result.data.length !== 1 ||
            thread?.id !== check.frame.params?.threadId || thread.cwd !== this.sessions.cwd)
          return reject("unverified legacy workspace thread");
        try {
          if (!check.commit()) return reject("invalid legacy workspace thread");
        } catch { return reject("cannot copy legacy workspace thread"); }
        // The original request has never been sent. Apply the normal checks,
        // MCP mapping and team policy exactly once after publication.
        return this.fromClient(check.frame);
      }
      if (!this.ready && id === this.init) {
        if (frame.error) return this.fail(new Error("remote initialization failed"));
        // The official app-server identifies itself as <client>/<version>.
        // Never transmit an execution token to an unidentified App Server.
        const version = typeof result?.userAgent === "string" && parseVersion(result.userAgent.split(" ")[0]);
        if (!version) return this.fail(new Error("unable to verify Codex App Server version"));
        try { checkVersion("codex", version); }
        catch (error) { return this.fail(error as Error); }
        this.reply = frame;
        this.remote({ method: "initialized", params: {} });
        this.remote({ id: this.add, method: "environment/add", params: {
          environmentId: this.env.environmentId, execServerUrl: this.channel.url,
          authBearerToken: this.channel.token,
        } });
        return;
      }
      if (id === this.add) {
        if (frame.error) return this.fail(new Error("exec-server registration failed"));
        return this.remote({ id: this.info, method: "environment/info", params: { environmentId: this.env.environmentId } });
      }
      if (id === this.info) {
        if (!this.reply || !result?.cwd || realpathSync(fileURLToPath(result.cwd)) !== realpathSync(this.env.cwd)) {
          return this.fail(new Error("work environment verification failed"));
        }
        this.ready = true;
        this.connected();
        this.client(this.reply);
        this.reply = undefined;
        return;
      }
      const request = this.pending.get(id);
      // A duplicate reply has no request context to apply workspace filters.
      if (!request) return;
      const action = request.method;
      this.pending.delete(id);
      if (request?.routes && !result?.thread) request.routes.abort();
      // turn/start acknowledges acceptance, not completion. Notifications
      // can arrive before the response, including a very short entire turn.
      // A thread can be closed and loaded again before an older RPC returns.
      // Forward that reply once, but only mutate its own live subscription.
      const current = request.threadId && request.binding && this.active.get(request.threadId) === request.binding
        ? request.threadId : undefined;
      if (action === "thread/unsubscribe" && current &&
          ["notLoaded", "notSubscribed", "unsubscribed"].includes(result?.status)) this.release(current);
      if (action === "turn/start" && current && result?.turn?.id) {
        const owner = this.turns.get(result.turn.id);
        if (owner && owner !== current) return this.fail(new Error("wrong turn owner"));
        const completed = request.completed?.get(result.turn.id);
        if (completed === undefined && result.turn.status === "inProgress") this.turns.set(result.turn.id, current);
        if (request.change && this.promptChanges.get(current) === request.change) {
          request.change.turnId = result.turn.id;
          if (completed !== undefined) this.completeChange(current, result.turn.id, completed);
        }
      }
      if (result && action === "thread/list") {
        result.data = result.data.filter((thread: { id: string }) => this.sessions.owns(thread.id));
      }
      if (result && action === "thread/loaded/list")
        result.data = result.data.filter((threadId: string) => this.active.has(threadId) && this.sessions.owns(threadId));
      if (result && action === "thread/read" && (!request?.threadId || result.thread?.id !== request.threadId ||
          !this.sessions.owns(request.threadId)))
        return this.client({ id, error: { code: -32602, message: "unknown workspace thread" } });
      if (result && (action === "thread/start" || action === "thread/resume")) {
        const thread = result.thread;
        if (action === "thread/start") {
          if (thread.environments?.length !== 1 || thread.environments[0].environmentId !== this.env.environmentId ||
              thread.environments[0].cwd !== this.env.cwd) return this.fail(new Error("wrong thread environment"));
          try { this.sessions.record(thread.id, { type: "thread", id: thread.id, cwd: this.sessions.cwd }, true); }
          catch { return this.fail(new Error("could not reserve Codex thread")); }
        } else if (thread.id !== request?.threadId || !this.sessions.owns(thread.id)) {
          return this.fail(new Error("wrong resumed thread"));
        }
        if (!this.active.has(thread.id)) this.active.set(thread.id, Symbol());
        if (request?.routes) {
          const scopes = this.routes.get(thread.id) ?? new Set<AbortController>();
          scopes.add(request.routes);
          this.routes.set(thread.id, scopes);
        }
        // Codex 0.178 replays the original developer message on resume.
        // Send changed instructions as application context on the next turn.
        const change = this.sessions.promptChange(thread.id, request?.instructions);
        if (change) this.promptChanges.set(thread.id, {
          hash: change.hash, update: action === "thread/resume" ? change.text : undefined,
        });
        else this.promptChanges.delete(thread.id);
        this.channel.registerSession?.(thread.id);
      }
    }
    const legacy = method === "applyPatchApproval" || method === "execCommandApproval";
    const threadId = legacy ? p.conversationId : p.threadId ?? p.thread?.id;
    if (this.active.has(threadId) && !this.sessions.owns(threadId)) return this.fail(new Error("Codex workspace changed"));
    const turnId = p.turnId ?? p.turn?.id;
    const owner = this.turns.get(turnId);
    // Turn-scoped item notifications can arrive after completion or
    // unsubscribe. Do not render or index them as part of a later turn.
    if (id == null && method?.startsWith("item/") &&
        (!this.active.has(threadId) || (turnId != null && owner !== threadId))) return;
    if (method && id != null && (legacy || method.startsWith("item/") || method === "mcpServer/elicitation/request")) {
      if (!this.active.has(threadId) || (legacy && p.threadId != null && p.threadId !== threadId))
        return this.remote({ id, error: { code: -32602, message: "unknown workspace thread" } });
      if (p.turnId != null && owner !== threadId)
        return this.remote({ id, error: { code: -32602, message: "wrong turn" } });
    }
    if (method && owner && owner !== threadId) {
      if (id != null) this.remote({ id, error: { code: -32602, message: "wrong turn" } });
      return;
    }
    if (method === "turn/started" && p.turn?.id && this.active.has(p.threadId)) this.turns.set(p.turn.id, p.threadId);
    if (method === "turn/completed" && p.turn?.id && this.active.has(p.threadId)) {
      this.reviews.observe(method, p);
      this.turns.delete(p.turn.id);
      // An interrupted turn may end before serverRequest/resolved. Never
      // deliver an answer for that turn after completion, even on ID reuse.
      for (const [id, request] of this.requests) {
        if (request.threadId === p.threadId && request.turnId === p.turn.id) this.requests.delete(id);
      }
      // Only pending starts on this thread can still acknowledge this turn.
      // A slow unrelated RPC must not retain every prior completion.
      for (const request of this.pending.values()) {
        if (request.method === "turn/start" && request.threadId === p.threadId &&
            request.binding === this.active.get(p.threadId) && !request.completed?.has(p.turn.id))
          (request.completed ??= new Map()).set(p.turn.id, p.turn.status === "completed");
      }
      this.completeChange(p.threadId, p.turn.id, p.turn.status === "completed");
    }
    if (method === "thread/search/partial") return;
    // An on-disk thread may receive list metadata. Its turn events and
    // approval requests belong only to the connection that loaded it.
    if (threadId && !this.active.has(threadId) &&
        (id != null || !method || !historyEvents.has(method) || !this.sessions.owns(threadId))) {
      if (id != null) this.remote({ id, error: { code: -32602, message: "unknown workspace thread" } });
      return;
    }
    if (method === "serverRequest/resolved") {
      const request = this.requests.get(p.requestId);
      if (!request || request.threadId !== threadId) return;
      this.requests.delete(p.requestId);
      frame = { ...frame, params: { ...p, requestId: request.adapterId } };
    }
    if (threadId && (method === "thread/closed" || method === "thread/archived" || method === "thread/deleted" ||
        (method === "thread/status/changed" && p.status?.type === "notLoaded"))) this.release(threadId);
    if (method && this.active.has(threadId) && (method === "turn/completed" || this.turns.get(p.turnId) === threadId)) {
      if (method.startsWith("item/autoApprovalReview/")) this.reviews.observe(method, p);
      this.channel.retries?.observe(method, p);
    }
    if (method && id != null) {
      const adapterId = randomUUID();
      this.requests.set(id, { method, threadId, turnId: p.turnId, adapterId });
      frame = { ...frame, id: adapterId };
    }
    if (threadId && method === "item/completed" && this.active.has(threadId)) {
      const item = p.item;
      if (item.type === "agentMessage" || item.type === "userMessage") {
        this.sessions.record(threadId, { type: item.type, id: item.id, text: item.text ?? item.content
          .filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") });
      }
    }
    this.client(frame);
  };
}
