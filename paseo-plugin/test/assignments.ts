import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AgentToolContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { Assignments, assignmentLabel, memberLabel, parentLabel, requestLabel } from "../server/team-assignments";
import { registerActivity } from "../server/team-activity";

function fixture() {
  const gate = new Assignments();
  let seq = 5;
  const lead = { id: "lead", workspaceId: "w", provider: "cli-remote-cc", status: "running",
    metadata: { "cli-remote.team": {} }, labels: {}, pendingPermissions: [] };
  const child = (id: string, labels: Record<string, string>, status = "running", parent = "lead") => ({
    ...lead, id, status, metadata: {}, labels: { ...labels, [parentLabel]: parent,
      [memberLabel]: JSON.stringify({ name: "tests", provider: lead.provider, workspaceId: "w", parent }) } as Record<string, string>,
  });
  const rows: Array<typeof lead | ReturnType<typeof child>> = [lead];
  const archives: string[] = [];
  const ctx = { agent: lead, signal: new AbortController().signal, paseo: {
    agents: {
      list: async () => ({ entries: rows.map(agent => ({ agent })), pageInfo: { hasMore: false } }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: rows.find(row => row.id === id) }),
        archive: async () => archives.push(id),
        timeline: { refetch: async () => ({ epoch: "one", entries: [
          { item: { type: "user_message" }, seqStart: seq }, { item: { type: "tool_call" }, seqStart: seq + 1 },
        ] }) },
      }),
    },
    workspaces: { ref: () => ({ refresh: async () => ({ id: "w" }) }) },
  } } as unknown as AgentToolContext;
  const team = { lead: "main", members: ["tests"], maxParallel: 1, maxAssignments: 2 };
  const prepare = (key: string, retryOf?: string) =>
    gate.prepare(ctx, "w", team, { role: "tests", assignment: key.repeat(64), retryOf });
  const start = async (key: string, id: string, retryOf?: string) => {
    const result = await prepare(key, retryOf);
    assert.ok(result.labels);
    const a = child(id, { ...result.labels, [assignmentLabel]: key.repeat(64) });
    const req = { workspaceId: "w", agentId: id, labels: a.labels } as unknown as PluginSessionOpenRequest;
    gate.claim(req, "tests");
    assert.throws(() => gate.claim(req, "tests"), /reservation/);
    rows.push(a);
    return a;
  };
  return { prepare, start, rows, child, archives, ctx, lead, next: () => seq++ };
}

test("parallel calls share a reservation, not just the worker's local guard", async () => {
  const { prepare } = fixture();
  const r = await Promise.allSettled([prepare("a"), prepare("b"), prepare("a")]);
  assert.deepEqual(r.map(x => x.status), ["fulfilled", "rejected", "rejected"]);
  await assert.rejects(prepare("b"), /concurrency/);
  await assert.rejects(prepare("a"), /already starting/);
});

test("a retry targets a finished child once, consumes budget and new user input resets only the budget", async () => {
  const { prepare, start, next } = fixture();
  const first = await start("a", "one");
  await assert.rejects(prepare("b", "one"), /finished/);
  await assert.rejects(prepare("b", "foreign"), /finished/);
  assert.equal((await prepare("a")).members[0]?.agentId, "one");
  first.status = "idle";
  Object.assign(first.metadata, { "cli-remote.outcome": "completed" });
  const again = await start("b", "two", "one");
  again.status = "error";
  assert.equal((await prepare("c", "one")).members[0]?.agentId, "two");
  await assert.rejects(prepare("c"), /budget/);
  next();
  const third = await start("c", "three");
  assert.notEqual(first.labels[requestLabel], third.labels[requestLabel]);
});

test("workspace concurrency includes permissions from other leads but not ordinary agents", async () => {
  const { rows, child, prepare } = fixture();
  const waiting = child("waiting", {}, "idle", "other");
  Object.assign(waiting, { pendingPermissions: [{ id: "p" }] });
  rows.push(waiting);
  await assert.rejects(prepare("a"), /concurrency/);
  rows.pop();
  assert.ok((await prepare("a")).labels);
});

test("cancel and archive stop only active members of the relevant team", async () => {
  const { rows, child, ctx, lead, archives } = fixture();
  rows.push(child("live", {}), child("finished", {}, "idle"), child("other", {}, "running", "another"));
  const hooks = new Map<string, Function>();
  registerActivity({ handle() {}, addHook(name: string, fn: Function) { hooks.set(name, fn); } } as unknown as PluginServerContext, new Assignments());
  const turn = hooks.get("agent.turn.after")!;
  await turn({ agent: lead, outcome: { kind: "completed" } }, ctx);
  assert.deepEqual(archives, []);
  await turn({ agent: lead, outcome: { kind: "canceled" } }, ctx);
  assert.deepEqual(archives, ["live"]);
  await hooks.get("agent.archive.after")!({ agent: lead }, ctx);
  assert.deepEqual(archives, ["live", "live"]);
  await hooks.get("workspace.archive.after")!({ workspace: { id: "w" } }, ctx);
  assert.deepEqual(archives.slice(2), ["live", "other"]);
});
