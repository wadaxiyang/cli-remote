import { workerCodex } from "../src/compatibility";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { CodexRetries } from "../src/codex/retry";
import type { ReviewMetrics } from "../src/connections";
import { AutoReviews } from "../src/codex/reviews";
import { Bridge } from "../src/codex/bridge";
import { Sessions } from "../src/sessions";
import type { Frame } from "../src/wire";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(userAgent?: string, retries?: CodexRetries, reviews?: AutoReviews,
  publish?: (servers: Record<string, unknown>, scope?: AbortSignal) => object) {
  dir = mkdtempSync(join(tmpdir(), "cli-remote-unit-"));
  const sessions = new Sessions("codex", "center", dir, "worker", dir);
  const remote: Frame[] = [], client: Frame[] = [], failures: string[] = [];
  const bridge = new Bridge(sessions, { reviews, retries, publish, token: "test-secret", url: "ws://127.0.0.1:4321" },
    f => remote.push(f), f => client.push(f), e => failures.push(e.message), () => {});
  const send = bridge.fromClient, receive = bridge.fromServer;
  send({ id: 0, method: "initialize", params: { capabilities: { other: true } } });
  expect(remote[0]?.params?.capabilities).toEqual({ other: true, experimentalApi: true });
  receive({ id: 0, result: { userAgent: userAgent ?? "cli-remote/" + workerCodex } });
  if (!userAgent) expect(remote.at(-1)?.method).toBe("environment/add");
  function register(path = dir) {
    receive({ id: remote.at(-1)!.id, result: {} });
    expect(remote.at(-1)?.method).toBe("environment/info");
    receive({ id: remote.at(-1)!.id, result: { cwd: pathToFileURL(path).href } });
  }
  return { bridge, sessions, remote, client, failures, send, receive, register };
}

test("missing Codex version fails before sharing the execution endpoint", () => {
  const { failures, remote } = setup("unknown");
  expect(failures[0]).toContain("verify Codex");
  expect(remote).toHaveLength(1);
});

test("known Codex mismatch fails before sharing the execution endpoint", () => {
  const { failures, remote, client } = setup("cli-remote/99.0.1 (Linux)");
  expect(failures[0]).toContain("worker exec-server requires");
  expect(remote).toHaveLength(1);
  expect(JSON.stringify(remote)).not.toContain("test-secret");
  expect(client).toBeEmpty();
});

test("registration gates work and fails without leaking the channel token", () => {
  const { send, receive, remote, client, failures } = setup();
  expect(client).toBeEmpty();
  send({ id: 1, method: "thread/start", params: {} });
  expect(client[0]?.error).toBeDefined();
  receive({ id: remote.at(-1)!.id, error: { message: "test-secret" } });
  expect(failures).toEqual(["exec-server registration failed"]);
  expect(JSON.stringify(client)).not.toContain("test-secret");
});

test("wrong execution directory never releases initialize", () => {
  const { register, client, failures } = setup();
  register(tmpdir());
  expect(client).toBeEmpty();
  expect(failures).toEqual(["work environment verification failed"]);
});

test("wrong thread environment cannot create a resumable session", () => {
  const { register, send, receive, remote, failures, sessions } = setup();
  register();
  send({ id: 1, method: "thread/start", params: { cwd: dir, config: { projects: { x: {} } } } });
  expect(remote.at(-1)?.params?.environments).toEqual([{ environmentId: "work", cwd: dir }]);
  expect(remote.at(-1)?.params?.config).toEqual({ auto_review: { timeout_ms: 600_000 } });
  receive({ id: 1, result: { thread: { id: "unbound", environments: [] } } });
  expect(failures).toEqual(["wrong thread environment"]);
  expect(sessions.ids()).toBeEmpty();
});

test("resume requires the requested thread and binds every turn", () => {
  const { register, send, receive, remote, failures, sessions, client } = setup();
  register();
  for (const id of ["a", "b"]) sessions.record(id, { id });
  send({ id: 1, method: "thread/resume", params: { threadId: "a" } });
  receive({ id: 1, result: { thread: { id: "a", environments: [] } } });
  for (const id of [2, 3]) {
    send({ id, method: "turn/start", params: { threadId: "a", environments: [{ environmentId: "local" }] } });
    expect(remote.at(-1)?.params?.environments).toEqual([{ environmentId: "work", cwd: dir }]);
  }
  send({ id: 4, method: "turn/start", params: { threadId: "a", cwd: tmpdir() } });
  expect(client.at(-1)?.error).toBeDefined();
  send({ id: 5, method: "thread/resume", params: { threadId: "a" } });
  receive({ id: 5, result: { thread: { id: "b" } } });
  expect(failures).toEqual(["wrong resumed thread"]);
});

test("Paseo prompt updates are scoped to a resumed thread and committed only after completion", () => {
  const { register, send, receive, remote, sessions } = setup();
  register();
  const original = process.env.PASEO_AGENT_ID;
  process.env.PASEO_AGENT_ID = "fixture";
  try {
    for (const id of ["a", "b"]) sessions.record(id, { id });
    const resume = (threadId: string, developerInstructions?: string) => {
      send({ id: 1, method: "thread/resume", params: { threadId, developerInstructions } });
      receive({ id: 1, result: { thread: { id: threadId } } });
    };
    const other = { kind: "untrusted", value: "existing context" };
    const turn = (threadId: string, status = "completed") => {
      send({ id: 2, method: "turn/start", params: { threadId, additionalContext: { other } } });
      const turn = { id: "t", status };
      receive({ id: 2, result: { turn } });
      receive({ method: "turn/completed", params: { threadId, turn } });
      return remote.at(-1)?.params?.additionalContext;
    };
    resume("a", "first");
    resume("b");
    expect(turn("b")).toEqual({ other });
    expect(sessions.metadata("a")).toEqual({});
    const updated = { other, paseo_instructions: { kind: "application", value: "first" } };
    expect(turn("a", "interrupted")).toEqual(updated);
    expect(sessions.metadata("a")).toEqual({});
    expect(turn("a")).toEqual(updated);
    expect(JSON.stringify(sessions.metadata("a"))).not.toContain("first");
    resume("a", "first");
    expect(turn("a")).toEqual({ other });
    resume("a", "changed");
    expect(turn("a").paseo_instructions.value).toBe("changed");
  } finally {
    if (original === undefined) delete process.env.PASEO_AGENT_ID;
    else process.env.PASEO_AGENT_ID = original;
  }
});

test("scope includes host, machine and project, filtering both requests and events", () => {
  const { register, send, receive, remote, client, sessions } = setup();
  register();
  send({ id: 1, method: "thread/list", params: {} });
  expect(client.at(-1)?.result.data).toBeEmpty();
  expect(remote.at(-1)?.method).toBe("environment/info");
  sessions.record("mine", {});
  expect(() => sessions.record("../other", {})).toThrow();
  for (const other of [
    new Sessions("codex", "center", dir, "another", dir),
    new Sessions("codex", "center", tmpdir(), "worker", dir),
    new Sessions("codex", "another", dir, "worker", dir),
  ]) expect(other.owns("mine")).toBeFalse();
  send({ id: 2, method: "thread/list", params: {} });
  expect(remote.at(-1)?.params?.includedThreadIds).toEqual(["mine"]);
  receive({ id: 2, result: { data: [{ id: "mine" }, { id: "foreign" }] } });
  expect(client.at(-1)?.result.data).toEqual([{ id: "mine" }]);
  const count = client.length;
  receive({ method: "item/completed", params: { threadId: "foreign" } });
  expect(client.length).toBe(count);
  for (const method of ["thread/resume", "turn/start", "command/exec", "fs/readFile", "account/login/start"]) {
    send({ id: 3, method, params: { threadId: "foreign" } });
    expect(client.at(-1)?.error).toBeDefined();
  }
  expect(remote.at(-1)?.id).toBe(2);
});

test("Codex drains only after the last turn, RPC and approval are settled", () => {
  const { bridge, send, receive, register, sessions, client, remote } = setup();
  expect(bridge.idle).toBeFalse();
  register();
  const threadId = "a", turn = { id: "t", status: "inProgress" };
  sessions.record(threadId, { id: threadId });
  send({ id: 1, method: "thread/resume", params: { threadId } });
  expect(bridge.idle).toBeFalse();
  receive({ id: 1, result: { thread: { id: threadId } } });
  expect(bridge.idle).toBeTrue();
  send({ id: 2, method: "turn/start", params: { threadId } });
  expect(bridge.idle).toBeFalse();
  receive({ id: 2, result: { turn } });
  expect(bridge.idle).toBeFalse();
  receive({ method: "turn/started", params: { threadId, turn } });
  expect(bridge.activity).toBe("running");
  receive({ id: 3, method: "item/commandExecution/requestApproval", params: { threadId } });
  expect(bridge.activity).toBe("approval");
  const approval = client.at(-1)!.id;
  send({ id: 3, method: "turn/interrupt", params: { threadId } });
  receive({ id: 3, result: {} });
  expect(bridge.idle).toBeFalse();
  receive({ method: "turn/completed", params: { threadId, turn } });
  expect(bridge.idle).toBeFalse();
  send({ id: approval, result: { decision: "decline" } });
  expect(remote.at(-1)).toEqual({ id: 3, result: { decision: "decline" } });
  expect(bridge.activity).toBe("idle");
  expect(bridge.idle).toBeTrue();

  send({ id: 4, method: "turn/start", params: { threadId } });
  receive({ method: "turn/started", params: { threadId, turn } });
  receive({ method: "turn/completed", params: { threadId, turn } });
  expect(bridge.idle).toBeFalse();
  receive({ id: 4, result: { turn } });
  expect(bridge.idle).toBeTrue();
});

test("only live Codex turns on loaded threads can publish a retry notice", () => {
  const notices: unknown[] = [];
  const { register, sessions, send, receive, client } = setup(undefined, new CodexRetries(r => notices.push(r)));
  register();
  const threadId = "loaded", turn = { id: "turn", status: "inProgress" };
  for (const id of [threadId, "not-loaded"]) sessions.record(id, { id });
  send({ id: 1, method: "thread/resume", params: { threadId } });
  receive({ id: 1, result: { thread: { id: threadId } } });
  receive({ method: "turn/started", params: { threadId, turn } });
  const params = { threadId, turnId: turn.id, willRetry: true, error: { message: "Reconnecting... 1/5" } };
  for (const id of ["not-loaded", "foreign"]) receive({ method: "error", params: { ...params, threadId: id } });
  receive({ method: "error", params: { ...params, turnId: "old" } });
  expect(notices).toBeEmpty();
  receive({ method: "error", params });
  expect(notices).toMatchObject([{ attempt: 1, limit: 5 }]);
  expect(client.at(-1)).toEqual({ method: "error", params });
  receive({ method: "turn/completed", params: { threadId, turn: { ...turn, status: "interrupted" } } });
  receive({ method: "error", params });
  expect(notices).toHaveLength(2);
  expect(notices.at(-1)).toBeUndefined();
});

test("auto review timeout preserves policy and tracks only active approvals for the matching turn", () => {
  const metrics: ReviewMetrics[] = [];
  const reviews = new AutoReviews(420_000, m => metrics.push(m));
  const { register, bridge, sessions, send, receive, remote } = setup(undefined, undefined, reviews);
  register();
  const threadId = "mine", turnId = "t1";
  sessions.record(threadId, {});
  send({ id: 1, method: "thread/resume", params: { threadId, approvalsReviewer: "user",
    config: { auto_review: { policy: "preserve" }, features: { other: true } } } });
  expect(remote.at(-1)?.params).toMatchObject({ approvalsReviewer: "user",
    config: { auto_review: { policy: "preserve", timeout_ms: 420000 }, features: { other: true } } });
  receive({ id: 1, result: { thread: { id: threadId } } });
  const start = { threadId, turnId, reviewId: "private-review", action: { command: "private-command" } };
  const started = "item/autoApprovalReview/started", completed = "item/autoApprovalReview/completed";
  receive({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  receive({ method: started, params: { ...start, threadId: "foreign" } });
  receive({ method: started, params: { ...start, turnId: "stale" } });
  reviews.overloaded(Date.now() + 10000);
  expect(metrics).toBeEmpty();
  receive({ method: started, params: start });
  receive({ method: started, params: start });
  expect(bridge.activity).toBe("approval");
  expect(metrics).toHaveLength(1);
  const since = metrics[0].autoReview!.since;
  receive({ method: started, params: { ...start, reviewId: "second" } });
  const busyUntil = Date.now() + 5000;
  reviews.overloaded(busyUntil);
  expect(metrics.at(-1)?.autoReview).toEqual({ count: 2, since, timeoutMs: 420000, busyUntil });
  receive({ method: completed, params: { ...start, review: { status: "timedOut", rationale: "private" } } });
  expect(metrics.at(-1)).toMatchObject({ autoReview: { count: 1 }, lastAutoReview: "timedOut" });
  expect(bridge.activity).toBe("approval");
  receive({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
  expect(metrics.at(-1)?.autoReview).toBeUndefined();
  expect(bridge.activity).toBe("idle");
  receive({ method: started, params: start });
  expect(bridge.idle).toBeTrue();
  expect(JSON.stringify(metrics)).not.toContain("private");
});

test("Codex ignores another thread's resolution of a live approval, including loaded siblings", () => {
  const { register, sessions, send, receive, bridge, client } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  receive({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "one" } });
  const count = client.length;
  for (const threadId of ["foreign", "two"]) {
    receive({ method: "serverRequest/resolved", params: { threadId, requestId: 7 } });
    expect(bridge.activity).toBe("approval");
    expect(client).toHaveLength(count);
  }
  receive({ method: "serverRequest/resolved", params: { threadId: "one", requestId: 7 } });
  expect(bridge.idle).toBeTrue();
  expect(client).toHaveLength(count + 1);
});

test("Codex history entries alone cannot subscribe to tool calls or approve work", () => {
  const { register, sessions, receive, remote, bridge, client } = setup();
  register();
  const threadId = "on-disk";
  sessions.record(threadId, {});
  const count = client.length;
  receive({ method: "item/agentMessage/delta", params: { threadId, delta: "another session" } });
  receive({ id: 8, method: "item/commandExecution/requestApproval", params: { threadId } });
  expect(client).toHaveLength(count);
  expect(remote.at(-1)).toMatchObject({ id: 8, error: { code: -32602 } });
  expect(bridge.idle).toBeTrue();
});

test("Codex scopes loaded IDs, read replies and realtime events to the requesting workspace", () => {
  const { register, sessions, send, receive, remote, client } = setup();
  register();
  for (const id of ["live", "history"]) sessions.record(id, {});
  send({ id: 1, method: "thread/resume", params: { threadId: "live" } });
  receive({ id: 1, result: { thread: { id: "live" } } });
  send({ id: 2, method: "thread/loaded/list", params: {} });
  receive({ id: 2, result: { data: ["foreign", "history", "live"] } });
  expect(client.at(-1)?.result.data).toEqual(["live"]);
  send({ id: 3, method: "thread/read", params: { threadId: "history" } });
  receive({ id: 3, result: { thread: { id: "foreign" } } });
  expect(client.at(-1)).toMatchObject({ id: 3, error: { code: -32602 } });
  const count = client.length;
  receive({ method: "thread/realtime/transcript/delta", params: { threadId: "history", role: "assistant", delta: "late" } });
  receive({ method: "thread/search/partial", params: { requestId: 4, data: [{ thread: { id: "foreign" } }] } });
  expect(client).toHaveLength(count);
  receive({ method: "thread/name/updated", params: { threadId: "history", threadName: "renamed" } });
  expect(client.at(-1)?.params?.threadName).toBe("renamed");
  receive({ method: "thread/realtime/transcript/delta", params: { threadId: "live", role: "assistant", delta: "active" } });
  expect(client.at(-1)?.params?.delta).toBe("active");
  const sent = remote.length;
  for (const method of ["thread/search", "thread/search/stream"]) {
    send({ id: 4, method, params: { searchTerm: "global" } });
    expect(client.at(-1)?.error).toMatchObject({ code: -32602 });
  }
  expect(remote).toHaveLength(sent);
});

test("Codex retires only the MCP routes of an unloaded thread or a rejected open", () => {
  const signals: (AbortSignal | undefined)[] = [];
  const { register, sessions, send, receive, client, bridge } = setup(undefined, undefined, undefined,
    (_, scope) => { signals.push(scope); return {}; });
  register();
  for (const threadId of ["one", "two", "failed"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: {
      threadId, config: { mcp_servers: { local: { command: "fixture" } } },
    } });
    receive(threadId === "failed" ? { id: threadId, error: { code: -32000, message: "failed" } }
      : { id: threadId, result: { thread: { id: threadId } } });
  }
  expect(signals.map(s => s?.aborted)).toEqual([false, false, true]);
  receive({ id: 8, method: "item/commandExecution/requestApproval", params: { threadId: "one" } });
  receive({ method: "thread/status/changed", params: { threadId: "one", status: { type: "notLoaded" } } });
  expect(signals.map(s => s?.aborted)).toEqual([true, false, true]);
  expect(bridge.idle).toBeTrue();
  send({ id: 9, method: "turn/start", params: { threadId: "one" } });
  expect(client.at(-1)?.error).toMatchObject({ message: "thread not loaded" });
  receive({ method: "thread/closed", params: { threadId: "two" } });
  expect(signals.every(s => s?.aborted)).toBeTrue();
});

test("closed and unsubscribed Codex threads need a new resume before receiving events or starting work", () => {
  const { register, sessions, receive, send, bridge, client, remote } = setup();
  register();
  const resume = (threadId: string) => {
    send({ id: 1, method: "thread/resume", params: { threadId } });
    receive({ id: 1, result: { thread: { id: threadId } } });
  };
  for (const threadId of ["closed", "unsubscribed", "survivor"]) {
    sessions.record(threadId, {});
    resume(threadId);
  }
  send({ id: 2, method: "thread/unsubscribe", params: { threadId: "survivor" } });
  receive({ id: 2, error: { code: -32000, message: "busy" } });
  receive({ method: "thread/closed", params: { threadId: "closed" } });
  send({ id: 3, method: "thread/unsubscribe", params: { threadId: "unsubscribed" } });
  receive({ id: 3, result: { status: "unsubscribed" } });
  for (const threadId of ["closed", "unsubscribed"]) {
    const count = client.length;
    receive({ method: "item/agentMessage/delta", params: { threadId, delta: "late" } });
    receive({ id: 4, method: "item/commandExecution/requestApproval", params: { threadId } });
    expect(client).toHaveLength(count);
    expect(remote.at(-1)).toMatchObject({ id: 4, error: { code: -32602 } });
    send({ id: 5, method: "turn/start", params: { threadId } });
    expect(client.at(-1)).toMatchObject({ id: 5, error: { message: "thread not loaded" } });
  }
  expect(bridge.idle).toBeTrue();
  resume("closed");
  for (const threadId of ["closed", "survivor"]) {
    send({ id: threadId, method: "turn/start", params: { threadId } });
    expect(remote.at(-1)).toMatchObject({ id: threadId, params: { environments: [{ environmentId: "work", cwd: dir }] } });
  }
});

test("Codex retires only the closed thread's turn and drops late approval replies", () => {
  const { register, sessions, receive, send, bridge, remote, client } = setup();
  register();
  const approvals = new Map<string, Frame["id"]>();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
    receive({ id: threadId, method: "item/commandExecution/requestApproval", params: { threadId } });
    approvals.set(threadId, client.at(-1)!.id);
  }
  receive({ method: "turn/started", params: { threadId: "one", turn: { id: "t" } } });
  receive({ method: "item/autoApprovalReview/started", params: { threadId: "one", turnId: "t", reviewId: "r" } });
  receive({ method: "thread/closed", params: { threadId: "one" } });
  expect(bridge.activity).toBe("approval");
  const count = remote.length;
  send({ id: approvals.get("one"), result: { decision: "accept" } });
  expect(remote).toHaveLength(count);
  send({ id: approvals.get("two"), result: { decision: "decline" } });
  expect(remote.at(-1)).toMatchObject({ id: "two", result: { decision: "decline" } });
  expect(bridge.activity).toBe("idle");
});

test("duplicate or unsolicited Codex replies cannot bypass thread filtering", () => {
  const { register, sessions, send, receive, client } = setup();
  register();
  sessions.record("one", {});
  send({ id: 1, method: "thread/list", params: {} });
  const reply = () => ({ id: 1, result: { data: [{ id: "one" }, { id: "other-workspace" }] } });
  receive(reply());
  expect(client.at(-1)?.result.data).toEqual([{ id: "one" }]);
  const count = client.length;
  receive(reply());
  receive({ id: 2, result: { thread: { id: "other-workspace" } } });
  expect(client).toHaveLength(count);
});

test("Codex refuses interruption or steering of a thread loaded by a different connection", () => {
  const { register, sessions, send, remote, client } = setup();
  register();
  sessions.record("elsewhere", {});
  const before = remote.length;
  for (const method of ["turn/interrupt", "turn/steer"]) {
    send({ id: method, method, params: { threadId: "elsewhere", turnId: "old", expectedTurnId: "old" } });
    expect(remote).toHaveLength(before);
    expect(client.at(-1)).toMatchObject({ id: method, error: { code: -32602 } });
  }
});

test("a Codex sibling cannot claim another active turn's output, approval or completion", () => {
  const { register, sessions, send, receive, client, remote, bridge } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  const turn = { id: "turn-one", status: "inProgress" };
  receive({ method: "turn/started", params: { threadId: "one", turn } });
  const count = client.length;
  receive({ method: "item/agentMessage/delta", params: { threadId: "two", turnId: turn.id, delta: "misrouted" } });
  receive({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "two", turnId: turn.id } });
  receive({ method: "turn/completed", params: { threadId: "two", turn } });
  expect(client).toHaveLength(count);
  expect(remote.at(-1)).toMatchObject({ id: 7, error: { code: -32602 } });
  expect(bridge.activity).toBe("running");
  receive({ method: "turn/completed", params: { threadId: "one", turn } });
  expect(bridge.idle).toBeTrue();
});

test("reusing a resolved App Server request number cannot apply a late approval to another thread", () => {
  const { register, sessions, receive, send, client, remote, bridge } = setup();
  register();
  const ask = (threadId: string) => {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
    receive({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId } });
    expect(client.at(-1)?.method).toBe("item/commandExecution/requestApproval");
    return client.at(-1)!.id!;
  };
  const one = ask("one");
  receive({ method: "serverRequest/resolved", params: { threadId: "one", requestId: 7 } });
  expect(client.at(-1)?.params?.requestId).toBe(one);
  const two = ask("two");
  const count = remote.length;
  send({ id: one, result: { decision: "accept" } });
  expect(remote).toHaveLength(count);
  expect(bridge.activity).toBe("approval");
  expect(two).not.toBe(one);
  send({ id: two, result: { decision: "decline" } });
  expect(remote.at(-1)).toEqual({ id: 7, result: { decision: "decline" } });
  expect(bridge.idle).toBeTrue();
});

test("conflicting outstanding App Server requests cannot share a reply", () => {
  const { register, sessions, receive, send, client, remote, failures } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  const request = (threadId: string) => receive({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId } });
  request("one");
  const id = client.at(-1)!.id, count = client.length, sent = remote.length;
  request("two");
  send({ id, result: { decision: "accept" } });
  expect(client).toHaveLength(count);
  expect(remote).toHaveLength(sent);
  expect(failures).toEqual(["duplicate App Server request"]);
});

test("a second pending adapter request cannot replace the filter of an outstanding thread list", () => {
  const { register, sessions, send, receive, remote, client, failures } = setup();
  register();
  sessions.record("mine", {});
  send({ id: 3, method: "thread/list", params: {} });
  const count = remote.length;
  send({ id: 3, method: "account/read", params: {} });
  receive({ id: 3, result: { data: [{ id: "mine" }, { id: "foreign" }] } });
  expect(client.at(-1)?.result?.data).toEqual([{ id: "mine" }]);
  expect(remote).toHaveLength(count);
  expect(failures).toEqual(["duplicate adapter request"]);
});

test("a turn start response cannot reassign a sibling's executing turn", () => {
  const { register, sessions, receive, send, failures, client } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  const turn = { id: "t", status: "inProgress" };
  receive({ method: "turn/started", params: { threadId: "one", turn } });
  const count = client.length;
  send({ id: 55, method: "turn/start", params: { threadId: "two" } });
  receive({ id: 55, result: { turn } });
  receive({ method: "item/agentMessage/delta", params: { threadId: "two", turnId: turn.id, delta: "wrong" } });
  expect(client).toHaveLength(count);
  expect(failures).toEqual(["wrong turn owner"]);
});

test("a new Codex thread cannot append to an already registered history", () => {
  const { register, sessions, receive, send, client, failures } = setup();
  register();
  sessions.record("existing", { type: "thread", id: "existing" });
  const before = readFileSync(join(sessions.dir, "existing.jsonl"), "utf8"), count = client.length;
  send({ id: 4, method: "thread/start", params: { cwd: dir } });
  receive({ id: 4, result: { thread: { id: "existing", environments: [{ environmentId: "work", cwd: dir }] } } });
  expect(readFileSync(join(sessions.dir, "existing.jsonl"), "utf8")).toBe(before);
  expect(client).toHaveLength(count);
  expect(failures).toEqual(["could not reserve Codex thread"]);
});

test("a long pending listing cannot retain a completed turn across a new start", () => {
  const { register, sessions, receive, send, bridge } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  send({ id: 1, method: "thread/list", params: {} });
  const turn = { id: "reused", status: "inProgress" };
  receive({ method: "turn/started", params: { threadId: "one", turn } });
  receive({ method: "turn/completed", params: { threadId: "one", turn } });
  send({ id: 2, method: "turn/start", params: { threadId: "two" } });
  receive({ id: 2, result: { turn } });
  receive({ id: 1, result: { data: [] } });
  expect(bridge.activity).toBe("running");
  receive({ method: "turn/completed", params: { threadId: "two", turn } });
  expect(bridge.idle).toBeTrue();
});

test("a late completion cannot mark the next Codex prompt update as delivered", () => {
  const { register, sessions, send, receive, bridge } = setup();
  register();
  const threadId = "update";
  const before = process.env.PASEO_AGENT_ID;
  process.env.PASEO_AGENT_ID = "fixture";
  try {
    sessions.record(threadId, { id: threadId });
    send({ id: 1, method: "thread/resume", params: { threadId, developerInstructions: "new" } });
    receive({ id: 1, result: { thread: { id: threadId } } });
    const complete = (id: string) => receive({ method: "turn/completed",
      params: { threadId, turn: { id, status: "completed" } } });
    send({ id: 2, method: "turn/start", params: { threadId } });
    receive({ id: 2, result: { turn: { id: "current", status: "inProgress" } } });
    complete("older");
    expect(sessions.metadata(threadId)).toEqual({});
    receive({ method: "turn/completed", params: { threadId, turn: { id: "current", status: "interrupted" } } });
    complete("current");
    expect(sessions.metadata(threadId)).toEqual({});
    send({ id: 3, method: "turn/start", params: { threadId } });
    complete("fast");
    expect(sessions.metadata(threadId)).toEqual({});
    receive({ id: 3, result: { turn: { id: "fast", status: "inProgress" } } });
    expect(sessions.metadata(threadId).clientPromptHash).toBeString();
    expect(bridge.idle).toBeTrue();
  } finally {
    if (before === undefined) delete process.env.PASEO_AGENT_ID;
    else process.env.PASEO_AGENT_ID = before;
  }
});

for (const pending of ["turn/start", "thread/unsubscribe"])
test("a late " + pending + " response cannot mutate a newly resumed Codex binding", () => {
  const { register, sessions, receive, send, bridge, client, remote, failures } = setup();
  register();
  const threadId = "same";
  sessions.record(threadId, { id: threadId });
  const resume = (id: number) => {
    send({ id, method: "thread/resume", params: { threadId } });
    receive({ id, result: { thread: { id: threadId } } });
  };
  resume(1);
  send({ id: 2, method: pending, params: { threadId } });
  const turn = { id: "old", status: "inProgress" };
  if (pending === "turn/start") receive({ method: "turn/started", params: { threadId, turn } });
  receive({ method: "thread/closed", params: { threadId } });
  resume(3);
  // The adapter must get the answer to the original RPC exactly once.
  const reply = { id: 2, result: pending === "turn/start" ? { turn } : { status: "unsubscribed" } };
  receive(reply);
  receive(reply);
  expect(client.filter(f => f.id === 2)).toEqual([reply]);
  const count = client.length;
  receive({ id: 4, method: "item/commandExecution/requestApproval", params: { threadId, turnId: turn.id } });
  expect(client).toHaveLength(count);
  expect(remote.at(-1)).toMatchObject({ id: 4, error: { code: -32602 } });
  expect(bridge.idle).toBeTrue();
  send({ id: 5, method: "turn/start", params: { threadId } });
  expect(remote.at(-1)).toMatchObject({ id: 5, params: { environments: [{ environmentId: "work", cwd: dir }] } });
  expect(failures).toEqual([]);
});

test("Codex turn completion retires only that turn's approval and drops a late acceptance", () => {
  const { register, sessions, receive, send, remote, client, bridge } = setup();
  register();
  const approvals = new Map<string, Frame["id"]>();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
    const turnId = "turn-" + threadId;
    receive({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
    receive({ id: threadId, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
    expect(client.at(-1)?.method).toBe("item/commandExecution/requestApproval");
    approvals.set(threadId, client.at(-1)!.id);
  }
  receive({ method: "turn/completed", params: { threadId: "one", turn: { id: "turn-one", status: "interrupted" } } });
  const count = remote.length;
  send({ id: approvals.get("one"), result: { decision: "accept" } });
  expect(remote).toHaveLength(count);
  expect(bridge.activity).toBe("approval");
  send({ id: approvals.get("two"), result: { decision: "decline" } });
  expect(remote.at(-1)).toEqual({ id: "two", result: { decision: "decline" } });
  receive({ method: "turn/completed", params: { threadId: "two", turn: { id: "turn-two", status: "interrupted" } } });
  expect(bridge.idle).toBeTrue();
});

test("Codex cannot reopen permission requests for an ended turn on a loaded thread", () => {
  const { register, sessions, receive, send, remote, client, bridge } = setup();
  register();
  const threadId = "loaded", turn = { id: "ended" };
  sessions.record(threadId, {});
  send({ id: threadId, method: "thread/resume", params: { threadId } });
  receive({ id: threadId, result: { thread: { id: threadId } } });
  receive({ method: "turn/started", params: { threadId, turn } });
  receive({ method: "turn/completed", params: { threadId, turn } });
  const count = client.length;
  for (const method of ["item/fileChange/requestApproval", "item/permissions/requestApproval", "item/commandExecution/requestApproval"]) {
    receive({ id: method, method, params: { threadId, turnId: turn.id } });
    expect(client).toHaveLength(count);
    expect(remote.at(-1)).toMatchObject({ id: method, error: { code: -32602 } });
  }
  expect(bridge.idle).toBeTrue();
});

test("Codex legacy approval requests must identify a loaded conversation", () => {
  const { register, sessions, receive, send, remote, client, bridge } = setup();
  register();
  const threadId = "loaded";
  sessions.record(threadId, {});
  sessions.record("on-disk", {});
  send({ id: threadId, method: "thread/resume", params: { threadId } });
  receive({ id: threadId, result: { thread: { id: threadId } } });
  for (const method of ["applyPatchApproval", "execCommandApproval"]) {
    const count = client.length;
    for (const conversationId of ["foreign", "on-disk", undefined]) {
      receive({ id: 7, method, params: { conversationId } });
      expect(client).toHaveLength(count);
      expect(remote.at(-1)).toMatchObject({ id: 7, error: { code: -32602 } });
    }
    receive({ id: 7, method, params: { conversationId: threadId } });
    expect(client.at(-1)?.method).toBe(method);
    expect(bridge.activity).toBe("approval");
    send({ id: client.at(-1)!.id, result: { decision: "denied" } });
    expect(remote.at(-1)).toEqual({ id: 7, result: { decision: "denied" } });
    expect(bridge.idle).toBeTrue();
  }
});

test("Codex cannot forward or index late item events under a loaded sibling or a later turn", () => {
  const { register, sessions, send, receive, client } = setup();
  register();
  for (const threadId of ["one", "two"]) {
    sessions.record(threadId, {});
    send({ id: threadId, method: "thread/resume", params: { threadId } });
    receive({ id: threadId, result: { thread: { id: threadId } } });
  }
  const turn = { id: "first" };
  receive({ method: "turn/started", params: { threadId: "one", turn } });
  receive({ method: "turn/completed", params: { threadId: "one", turn } });
  receive({ method: "turn/started", params: { threadId: "one", turn: { id: "later" } } });
  const count = client.length;
  for (const threadId of ["one", "two"]) {
    const params = { threadId, turnId: turn.id };
    receive({ method: "item/agentMessage/delta", params: { ...params, delta: "late" } });
    receive({ method: "item/completed", params: { ...params, item: { type: "agentMessage", id: "x", text: "late" } } });
    expect(readFileSync(join(sessions.dir, threadId + ".jsonl"), "utf8")).toBe("{}\n");
  }
  receive({ method: "item/agentMessage/delta", params: { turnId: "missing", delta: "no owner" } });
  expect(client).toHaveLength(count);
  receive({ method: "item/completed", params: { threadId: "one", turnId: "later", item: { type: "agentMessage", id: "y", text: "current" } } });
  expect(client).toHaveLength(count + 1);
  expect(readFileSync(join(sessions.dir, "one.jsonl"), "utf8")).toContain("current");
});

test("a replaced Codex workspace cannot receive a pending approval or an input on the old connection", () => {
  const { register, sessions, send, receive, remote, client, failures } = setup();
  register();
  const threadId = "thread";
  sessions.record(threadId, {});
  send({ id: 1, method: "thread/resume", params: { threadId } });
  receive({ id: 1, result: { thread: { id: threadId } } });
  receive({ id: 9, method: "item/commandExecution/requestApproval", params: { threadId } });
  const approval = client.at(-1)!.id;
  const other = new Sessions("codex", "center", dir, "other", dir);
  other.record(threadId, {});
  renameSync(sessions.dir, join(dir, "old"));
  renameSync(other.dir, sessions.dir);
  const before = remote.length;
  send({ id: approval, result: { decision: "accept" } });
  send({ id: 2, method: "turn/start", params: { threadId } });
  expect(remote).toHaveLength(before);
  expect(failures).toContain("Codex workspace changed");
});

test("Codex invalidates active approvals and input after only the transcript moves", () => {
  const { register, sessions, send, receive, remote, client, failures } = setup();
  register();
  const threadId = "one";
  sessions.record(threadId, { type: "thread", id: threadId, cwd: dir }, true);
  send({ id: 1, method: "thread/resume", params: { threadId } });
  receive({ id: 1, result: { thread: { id: threadId } } });
  receive({ id: 9, method: "item/commandExecution/requestApproval", params: { threadId } });
  const approval = client.at(-1)!.id;
  const other = new Sessions("codex", "center", dir, "other", dir);
  other.record(threadId, { type: "thread", id: threadId, cwd: dir }, true);
  const path = join(sessions.dir, "one.jsonl");
  renameSync(join(other.dir, "one.jsonl"), path);
  const original = readFileSync(path), before = remote.length, events = client.length;
  send({ id: approval, result: { decision: "accept" } });
  send({ id: 2, method: "turn/start", params: { threadId } });
  expect(remote).toHaveLength(before);
  receive({ method: "item/completed", params: { threadId, item: { type: "agentMessage", id: "x", text: "late" } } });
  expect(client).toHaveLength(events);
  expect(readFileSync(path)).toEqual(original);
  expect(failures).toContain("Codex workspace changed");
});
