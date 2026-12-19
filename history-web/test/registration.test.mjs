import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { catalog, digest, importWorker } from "../index.mjs";
import { fixture, put } from "./fixture.mjs";

function queue(f, input = {}) {
  const {
    center = f.center,
    worker = f.worker,
    cwd = "/work/repo",
    id = randomUUID(),
    backend = "grok",
  } = input;
  const path = join(f.ctx.dir, "auto", randomUUID() + ".json");
  const scope = digest(["center", center, worker, cwd]);
  put(path, { center, worker, backend, scope, cwd, id, updated: Date.now(), runtime: "-", ...input });
  return path;
}

test("automatic registration works before the first snapshot, retries and delayed sync", (t) => {
  const f = fixture(0);
  t.after(f.close);
  f.ctx.db.exec("DELETE FROM workers");
  const id = randomUUID();
  const view = { projectId: "repo", project: "History", workspaceId: "ws", workspace: "dev" };
  queue(f, { id, view, updated: 1000 });
  queue(f, { id, view: { ...view, workspace: "feature" }, updated: 2000 });
  queue(f, { id, updated: 3000 });
  const { workers, sessions } = catalog(f.ctx);
  assert.equal(workers.length, 1);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].workspace, "feature");
  assert.equal(sessions[0].updated, 3000);
  assert.deepEqual(readdirSync(join(f.ctx.dir, "auto")), []);
  importWorker(f.ctx, f.report);
  queue(f, { id, view, updated: 1000 });
  assert.deepEqual(catalog(f.ctx).sessions, sessions);
  queue(f, { id, view: { ...view, workspaceId: "other" } });
  const [ambiguous] = catalog(f.ctx).sessions;
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.workspaceId, "");
});

test("manual labels survive registration and a removed worker cannot open a previously valid key", (t) => {
  const f = fixture();
  t.after(f.close);
  const [session] = catalog(f.ctx).sessions;
  const { id, cwd, backend } = session;
  const row = { id, cwd, backend, runtime: f.runtime };
  queue(f, row);
  const { sessions } = catalog(f.ctx);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, session.title);
  assert.equal(sessions[0].workspace, session.workspace);
  assert.ok(catalog(f.ctx, session.key));
  queue(f, { ...row, runtime: "f".repeat(64) });
  queue(f, { ...row, scope: "f".repeat(64) });
  queue(f, { ...row, center: randomUUID() });
  queue(f, { ...row, worker: randomUUID() });
  assert.equal(catalog(f.ctx).sessions.length, 1);
  unlinkSync(join(f.root, "workers", f.worker + ".json"));
  assert.equal(catalog(f.ctx, session.key), undefined);
  assert.equal(catalog(f.ctx).sessions.length, 0);
});

test("same path across workers stays separate and conflicting Codex keys fail closed", (t) => {
  const f = fixture(0);
  t.after(f.close);
  const worker = randomUUID();
  put(join(f.root, "workers", worker + ".json"), { id: worker, hostname: "ib1" });
  const id = randomUUID();
  queue(f, { id, backend: "codex" });
  queue(f, { worker, backend: "codex" });
  queue(f, { id });
  queue(f, { worker, id });
  const { workers, sessions } = catalog(f.ctx);
  assert.equal(workers.length, 2);
  assert.equal(new Set(sessions.map((s) => s.key)).size, 4);
  queue(f, { worker, id, backend: "codex" });
  assert.equal(catalog(f.ctx).sessions.length, 3);
  assert.equal(
    catalog(f.ctx).sessions.some((s) => s.backend === "codex" && s.id === id),
    false,
  );
});

test("failed transaction leaves registrations for the next refresh", (t) => {
  const f = fixture(0);
  t.after(f.close);
  const path = queue(f);
  f.ctx.db.exec("CREATE TRIGGER broken BEFORE INSERT ON registrations BEGIN SELECT RAISE(FAIL,'fail'); END;");
  assert.throws(() => catalog(f.ctx));
  assert.ok(existsSync(path));
  f.ctx.db.exec("DROP TRIGGER broken");
  assert.equal(catalog(f.ctx).sessions.length, 1);
  assert.ok(!existsSync(path));
});
