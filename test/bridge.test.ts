import { workerCodex } from "../src/compatibility";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

function setup(userAgent?: string, retries?: CodexRetries, reviews?: AutoReviews) {
  dir = mkdtempSync(join(tmpdir(), "cli-remote-unit-"));
  const sessions = new Sessions("codex", "center", dir, "worker", dir);
  const remote: Frame[] = [], client: Frame[] = [], failures: string[] = [];
  const bridge = new Bridge(sessions, { reviews, retries, token: "test-secret", url: "ws://127.0.0.1:4321" },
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
  const { bridge, send, receive, register, sessions } = setup();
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
  send({ id: 3, method: "turn/interrupt", params: { threadId } });
  receive({ id: 3, result: {} });
  expect(bridge.idle).toBeFalse();
  receive({ method: "turn/completed", params: { threadId, turn } });
  expect(bridge.idle).toBeFalse();
  send({ id: 3, result: { decision: "decline" } });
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
