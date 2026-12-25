import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { selections } from "../server/selections";
import { dashboard } from "../server/dashboard";
import { connectionSchema, ids } from "../shared/settings";
import { recovery } from "../shared/dashboard";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "recovery-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const command = join(dir, "cli");
  const disconnectId = randomUUID();
  // Use a real child with separate stdout/stderr without interactive input.
  writeFileSync(command, `#!/bin/sh
set -eu
test "$PWD" = "${dir}"
test "$CLI_REMOTE_SSH" = saved-ssh
echo "$*" >> calls
echo private >&2
test "$1 $2 $3 $4 $5 $6" = "codex recovery native --json --host saved"
if [ "$#" = 7 ]; then
  test "$7" = --release
  test "$CLI_REMOTE_EXPECT_DISCONNECT" = "${disconnectId}"
  echo '{"state":"released"}'
  echo '{"state":"absent"}' > state
else
  cat state
fi
`, { mode: 0o700 });
  const set = (value: object) => writeFileSync(join(dir, "state"), JSON.stringify(value));
  set({ state: "detached", lastActivity: "approval", elapsedMs: 12000, remainingMs: 80000, disconnectId });
  const c = connectionSchema.parse({ host: "saved", command, sshCommand: "saved-ssh" });
  let handler!: Function;
  const active = selections();
  t.after(dashboard({
    registerUsageSource() {},
    handle(contract: { name: string }, fn: Function) { if (contract.name === recovery.name) handler = fn; },
  } as unknown as PluginServerContext, async () => c, active));
  const target = { agentId: "target", workspaceId: "workspace" };
  const persistence = { version: 1, data: { sessionId: "native" } };
  const a: any = { id: target.agentId, workspaceId: target.workspaceId, provider: ids.codex, cwd: dir,
    status: "error", pendingPermissions: [], persistence: { provider: ids.codex, sessionId: "plugin:" + JSON.stringify(persistence),
      metadata: { pluginProviderPersistence: persistence } } };
  let reloads = 0, checks = 0;
  const ref = {
    refresh: async () => { checks++; return { agent: a }; },
    reload: async () => { reloads++; return { agent: { ...a, status: "idle" } }; },
  };
  const ctx = { paseo: {
    workspaces: { ref: () => ({ refresh: async () => ({ id: target.workspaceId, workspaceDirectory: dir }) }) },
    agents: { ref: (id: string) => { assert.equal(id, target.agentId); return ref; } },
  } };
  const call = async (action = "inspect", token?: string) =>
    recovery.output.parse(await handler(recovery.input.parse({ ...target, action, ...(token && { token }) }), ctx));
  return { active, call, a, c, set, disconnectId, target, ref, reloads: () => reloads, checks: () => checks,
    calls: () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
}

test("recovery RPC hides the native and disconnect IDs, rejects injected selectors and reopens only once", async t => {
  const f = fixture(t);
  for (const arg of ["cwd", "sessionId", "host", "args", "command", "confirm"])
    assert.equal(recovery.input.safeParse({ ...f.target, action: "inspect", [arg]: "/" }).success, false);
  assert.equal(recovery.input.safeParse({ ...f.target, action: "release" }).success, false);
  const data = await f.call();
  assert.equal(data.state, "detached");
  assert.equal(data.activity, "approval");
  assert.equal(data.remainingMs, 80000);
  assert.ok(data.token);
  assert.ok(!JSON.stringify(data).includes(f.disconnectId) && !JSON.stringify(data).includes("native"));
  assert.equal(f.reloads(), 0);
  const results = await Promise.all([f.call("release", data.token), f.call("release", data.token)]);
  assert.deepEqual(results.map(r => r.state).sort(), ["busy", "reopened"]);
  assert.equal((await f.call("release", data.token)).state, "changed");
  assert.equal(f.reloads(), 1);
  const check = "codex recovery native --json --host saved";
  assert.deepEqual(f.calls(), [check, check + " --release", check]);
});

test("a retry rechecks absence and never calls release, even with a switched action", async t => {
  const f = fixture(t);
  f.set({ state: "absent" });
  assert.equal((await f.call("release", (await f.call()).token)).state, "changed");
  const retry = await f.call();
  f.set({ state: "connected" });
  assert.equal((await f.call("retry", retry.token)).state, "changed");
  assert.equal(f.reloads(), 0);
  for (const state of ["connected", "shared", "untracked"]) {
    f.set({ state });
    assert.deepEqual(await f.call(), { state });
  }
  f.set({ state: "absent" });
  assert.equal((await f.call("retry", (await f.call()).token)).state, "reopened");
  assert.equal(f.reloads(), 1);
  assert.ok(f.calls().every(x => !x.includes("--release")));
});

test("recovery fails closed on a different provider, project, identity or launch settings", async t => {
  const f = fixture(t);
  const preview = await f.call();
  for (const [key, value] of Object.entries({ id: "other", workspaceId: "foreign", provider: ids.cc, cwd: "/", archivedAt: "yesterday" })) {
    const old = f.a[key];
    f.a[key] = value;
    await assert.rejects(f.call("release", preview.token));
    f.a[key] = old;
  }
  f.c.codexDaemon = false;
  await assert.rejects(f.call("release", preview.token));
  f.c.codexDaemon = true;
  f.a.persistence.metadata.pluginProviderPersistence.data.sessionId = "different";
  await assert.rejects(f.call("release", preview.token));
  f.a.persistence.sessionId = "plugin:" + JSON.stringify(f.a.persistence.metadata.pluginProviderPersistence);
  assert.equal((await f.call("release", preview.token)).state, "changed");
  f.a.persistence = { provider: ids.codex, sessionId: 'plugin:{"version":1,"data":{"sessionId":"native"}}' };
  const before = await f.call();
  f.c.host = "other";
  assert.equal((await f.call("release", before.token)).state, "changed");
  assert.equal(f.calls().length, 2);
  assert.equal(f.reloads(), 0);
});

test("a turn, pending approval or background work blocks release", async t => {
  const f = fixture(t);
  for (const [key, value] of Object.entries({ status: "running", activeTurn: {}, nextTurnPending: true,
    pendingPermissions: [{}], backgroundWork: { count: 1 } })) {
    const data = await f.call();
    const old = f.a[key];
    f.a[key] = value;
    assert.equal((await f.call("release", data.token)).state, "changed");
    f.a[key] = old;
  }
  assert.ok(f.calls().every(x => !x.includes("--release")));
  assert.equal(f.reloads(), 0);
});

test("the same disconnect can be released after a minute without entering a code", async t => {
  const f = fixture(t);
  const before = await f.call();
  const later = Date.now() + 61_000;
  const mock = t.mock.method(Date, "now", () => later);
  try { assert.equal((await f.call("release", before.token)).state, "reopened"); }
  finally { mock.mock.restore(); }
  assert.equal(f.reloads(), 1);
});

test("release remains visible if a turn arrives before reload or reload fails", async t => {
  for (const fail of [true, false]) {
    const f = fixture(t);
    const inspect = await f.call();
    if (fail) f.ref.reload = async () => { throw new Error("private"); };
    else {
      const original = f.ref.refresh;
      f.ref.refresh = async () => {
        if (f.checks() === 2) f.a.status = "running";
        return original();
      };
    }
    assert.equal((await f.call("release", inspect.token)).state, "released");
    assert.equal(f.calls().filter(x => x.includes("--release")).length, 1);
    assert.equal(f.reloads(), 0);
  }
});

test("a concurrent provider open wins even while the Paseo snapshot still looks idle", async t => {
  const f = fixture(t);
  f.a.status = "idle";
  const data = await f.call();
  const conn = f.active.track("codex", {
    onEvent: () => () => {}, send: async () => {}, close: async () => {},
  } as any);
  await conn.send({ type: "session.open", requestId: "open", sessionId: "runtime",
    config: { env: { PASEO_AGENT_ID: f.target.agentId, PASEO_WORKSPACE_ID: f.target.workspaceId } } } as any);
  try {
    assert.equal((await f.call("release", data.token)).state, "changed");
    assert.deepEqual(await f.call(), { state: "busy" });
    assert.ok(f.calls().every(x => !x.includes("--release")));
    assert.equal(f.reloads(), 0);
  } finally { await conn.close(); }
});
