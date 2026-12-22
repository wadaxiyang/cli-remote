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

// One ACP process serves one project. Fail closed until both RPCs complete.
// App Server and the ACP adapter have separate initialization protocols.
export class Bridge {
  private get env() { return { environmentId: "work", cwd: this.sessions.cwd }; }
  private readonly add = randomUUID();
  private readonly info = randomUUID();
  private init?: Id;
  private reply?: Frame;
  private ready = false;
  private pending = new Map<Id, { method: string; threadId?: string; instructions?: string }>();
  private promptChanges = new Map<string, { hash: string; update?: string }>();
  private verifying = new Map<Id, { frame: Frame; commit: () => boolean }>();
  private active = new Set<string>();
  private turns = new Map<string, string>();
  private reviews: AutoReviews;
  private requests = new Map<Id, string>();
  private completedBeforeReply = new Set<string>();

  get activity() {
    if (this.reviews.waiting) return "approval" as const;
    for (const method of this.requests.values()) if (/approval/i.test(method)) return "approval" as const;
    return this.idle ? "idle" as const : "running" as const;
  }

  get idle() {
    return this.ready && !this.verifying.size && !this.pending.size && !this.requests.size && !this.turns.size;
  }

  constructor(
    private sessions: Sessions,
    private channel: { reviews?: AutoReviews; retries?: import("./retry").CodexRetries; url: string; token: string; registerSession?: (id: string) => void; publish?: (servers: Record<string, any>) => object },
    private remote: Send,
    private client: Send,
    private fail: (e: Error) => void,
    private connected: () => void,
  ) { this.reviews = channel.reviews ?? new AutoReviews(); }

  fromClient = (frame: Frame) => {
    const { method, id, params: p = {} } = frame;
    if (!method) {
      if (id != null) this.requests.delete(id);
      return this.remote(frame);
    }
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
    if (/^(environment\/|command\/|fs\/|account\/(login|logout)|config\/(value|batchWrite)|thread\/(fork|environment\/|delete|archive|unarchive))/.test(method)) {
      return reject("operation not supported on remote host");
    }
    if (["thread/start", "thread/resume", "turn/start"].includes(method) && p.cwd && p.cwd !== this.sessions.cwd)
      return reject("wrong workspace");
    if ((method === "thread/start" || method === "thread/resume") && (p.path || p.history || p.ephemeral))
      return reject("unsupported thread source");
    if (p.threadId && !this.active.has(p.threadId) && !this.sessions.owns(p.threadId)) {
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
    if (method === "thread/start" || method === "thread/resume") {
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
        try { p.config.mcp_servers = this.channel.publish(p.config.mcp_servers); }
        catch { return reject("unsupported MCP configuration"); }
      }
      // The adapter trusts the selected directory locally. Don't transfer that
      // trust decision to a path with the same spelling on the SSH host.
      delete p.config.projects;
      if (method === "thread/start") p.environments = [this.env];
    }
    if (method === "turn/start") {
      if (!this.active.has(p.threadId)) return reject("thread not loaded");
      p.environments = [this.env];
      const update = this.promptChanges.get(p.threadId)?.update;
      if (update) p.additionalContext = { ...p.additionalContext,
        paseo_instructions: { kind: "application", value: update } };
    }
    if (id != null) {
      const instructions = process.env.PASEO_AGENT_ID && !policy && (method === "thread/start" || method === "thread/resume")
        ? p.developerInstructions : undefined;
      this.pending.set(id, { method, threadId: p.threadId, instructions });
    }
    this.remote(frame.params ? frame : { ...frame, params: p });
  };

  fromServer = (frame: Frame) => {
    const { id, method, params: p = {}, result } = frame;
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
      const action = request?.method;
      this.pending.delete(id);
      // turn/start acknowledges acceptance, not completion. Notifications
      // can arrive before the response, including a very short entire turn.
      if (action === "turn/start" && request?.threadId && result?.turn?.status === "inProgress" &&
          !this.completedBeforeReply.has(result.turn.id)) this.turns.set(result.turn.id, request.threadId);
      if (!this.pending.size) this.completedBeforeReply.clear();
      if (result && action === "thread/list") {
        result.data = result.data.filter((thread: { id: string }) => this.sessions.owns(thread.id));
      }
      if (result && (action === "thread/start" || action === "thread/resume")) {
        const thread = result.thread;
        if (action === "thread/start") {
          if (thread.environments?.length !== 1 || thread.environments[0].environmentId !== this.env.environmentId ||
              thread.environments[0].cwd !== this.env.cwd) return this.fail(new Error("wrong thread environment"));
          this.sessions.record(thread.id, { type: "thread", id: thread.id, cwd: this.sessions.cwd });
        } else if (thread.id !== request?.threadId || !this.sessions.owns(thread.id)) {
          return this.fail(new Error("wrong resumed thread"));
        }
        this.active.add(thread.id);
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
    if (method === "turn/started" && p.turn?.id && this.active.has(p.threadId)) this.turns.set(p.turn.id, p.threadId);
    if (method === "turn/completed" && p.turn?.id && this.active.has(p.threadId) &&
        (!this.turns.has(p.turn.id) || this.turns.get(p.turn.id) === p.threadId)) {
      this.reviews.observe(method, p);
      this.turns.delete(p.turn.id);
      if (this.pending.size) this.completedBeforeReply.add(p.turn.id);
      const change = this.promptChanges.get(p.threadId);
      if (change && p.turn.status === "completed") {
        this.sessions.saveMetadata(p.threadId, { clientPromptHash: change.hash });
        this.promptChanges.delete(p.threadId);
      }
    }
    if (method === "serverRequest/resolved") this.requests.delete(p.requestId);
    const threadId = p.threadId ?? p.thread?.id;
    if (threadId && !this.active.has(threadId) && !this.sessions.owns(threadId)) {
      if (id != null) this.remote({ id, error: { code: -32602, message: "unknown workspace thread" } });
      return;
    }
    if (method && this.active.has(threadId) && (method === "turn/completed" || this.turns.get(p.turnId) === threadId)) {
      if (method.startsWith("item/autoApprovalReview/")) this.reviews.observe(method, p);
      this.channel.retries?.observe(method, p);
    }
    if (method && id != null) this.requests.set(id, method);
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
