import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { appendFileSync, linkSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { zstdCompressSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { catalog, importWorker, digest } from "../index.mjs";
import { visible, readMessages } from "../messages.mjs";
import { startWeb } from "./web-fixture.mjs";
import { fixture, put } from "./fixture.mjs";

test("sync rejects unknown workers, mismatched scope and incomplete snapshots", (t) => {
  const f = fixture();
  t.after(f.close);
  const { ctx, report, worker } = f;
  const [row] = catalog(ctx).sessions;
  assert.equal(row.workspace, "feature/history");
  assert.equal(row.available, true);
  assert.throws(() => importWorker(ctx, report.replace(worker, randomUUID())));
  assert.throws(() => importWorker(ctx, report.slice(0, -4)));
  assert.equal(catalog(ctx).sessions.length, 1);
  const conflict = report.split("\n");
  conflict.splice(-1, 0, conflict.at(-2).replace("w0", "other"));
  importWorker(ctx, conflict.join("\n"));
  assert.equal(catalog(ctx).sessions[0].workspaceId, "");
  const other = randomUUID();
  put(join(f.root, "workers", other + ".json"), { id: other, hostname: "ib1" });
  assert.deepEqual(importWorker(ctx, report.replace(worker, other)), { matched: 0, skipped: 1 });
  assert.equal(catalog(ctx).sessions.length, 1);
  const forged = report.replaceAll(digest(["center", f.center, worker, row.cwd]), "a".repeat(64));
  assert.deepEqual(importWorker(ctx, forged), { matched: 0, skipped: 1 });
});

test("rechecks ownership, worker registration and symlinks on every detail request", (t) => {
  const f = fixture();
  t.after(f.close);
  const [row] = catalog(f.ctx).sessions;
  const record = catalog(f.ctx, row.key);
  const messages = readMessages(record).messages;
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, "Only visible text.");
  unlinkSync(record.path);
  symlinkSync(join(f.root, "cc-owners", row.id), record.path);
  assert.equal(catalog(f.ctx, row.key), undefined);
  unlinkSync(record.path);
  put(record.path, "{}");
  put(join(f.root, "cc-owners", row.id), "bad");
  assert.equal(catalog(f.ctx, row.key), undefined);
  unlinkSync(join(f.root, "workers", f.worker + ".json"));
  assert.equal(catalog(f.ctx).sessions.length, 0);
});

for (const change of ["hardlink", "replace"]) {
  test("a selected archive cannot switch to a different project before open via " + change, (t) => {
    const f = fixture(2);
    t.after(f.close);
    const row = catalog(f.ctx).sessions.find((item) => item.cwd.endsWith("/cli-remote"));
    const record = catalog(f.ctx, row.key);
    assert.equal(record.path, f.paths[0]);
    appendFileSync(record.path, '\n{"type":"user","message":{"content":"new"}}\n');
    assert.equal(readMessages(record).messages.at(-1).text, "new");
    if (change === "hardlink") {
      unlinkSync(record.path);
      linkSync(f.paths[1], record.path);
      assert.equal(catalog(f.ctx, row.key), undefined);
    } else renameSync(f.paths[1], record.path);
    assert.deepEqual(readMessages(record), { error: "changed" });
  });
}

test("read-only loopback endpoints require login, reject cross-origin and accept opaque keys only", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { url, setup } = await startWeb(t, f.ctx);
  const headers = await setup();
  assert.equal((await fetch(url + "/api/index")).status, 401);
  assert.equal((await fetch(url + "/api/index", { method: "POST", headers })).status, 405);
  assert.equal(
    (await fetch(url + "/api/index", { headers: { ...headers, Origin: "https://example.com" } })).status,
    403,
  );
  const index = await fetch(url + "/api/index", { headers });
  assert.match(index.headers.get("cache-control"), /no-store/);
  const data = await index.json();
  assert.ok(!JSON.stringify(data).includes("Only visible text."));
  const detail = await fetch(url + "/api/sessions/" + data.sessions[0].key, { headers });
  assert.equal((await detail.json()).messages.length, 2);
  assert.equal((await fetch(url + "/api/sessions/%2e%2e%2fsecrets", { headers })).status, 404);
});

test("native text filters skip internal, thinking, tool events and partial records", (t) => {
  const f = fixture();
  t.after(f.close);
  assert.equal(visible("codex", { type: "response_item", payload: { message: "internal" } }), undefined);
  assert.equal(
    visible("cc", { type: "user", message: { content: [{ type: "tool_result", text: "internal" }] } }),
    undefined,
  );
  assert.equal(visible("grok", { role: "assistant", content: "visible" }).text, "visible");
  assert.equal(
    visible("dsh", {
      type: "assistant/message",
      data: { message: { content: [{ type: "text", text: "answer" }] } },
    }).text,
    "answer",
  );
  const path = join(f.home, "sample.jsonl.zst");
  put(
    path,
    zstdCompressSync(
      Buffer.from('{"type":"event_msg","payload":{"type":"user_message","message":"test"}}\n{'),
    ),
  );
  const r = readMessages({ backend: "codex", path });
  assert.equal(r.skipped, 1);
  assert.equal(r.messages[0].text, "test");
});

test("paths for Codex, Grok and DeepSeek are bound to the worker project", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdirSync } = await import("node:fs");
  const f = fixture();
  t.after(f.close);
  const cwd = "/srv/work/repo",
    scope = digest(["center", f.center, f.worker, cwd]);
  const lines = ["worker\t" + f.worker];
  const ids = {};
  for (const b of ["codex", "grok", "dsh"]) {
    ids[b] = randomUUID();
    lines.push(
      ["project", b, scope, Buffer.from(cwd).toString("base64")].join("\t"),
      ["session", b, scope, "-", ids[b], "1700000000"].join("\t"),
    );
  }
  lines.push("done");
  importWorker(f.ctx, lines.join("\n"));
  const dir = join(f.home, ".codex");
  mkdirSync(dir);
  const db = new DatabaseSync(join(dir, "state_5.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE threads (id TEXT, cwd TEXT, model TEXT, rollout_path TEXT)");
  const path = join(dir, "sessions", "2026", "rollout-" + ids.codex + ".jsonl");
  put(path, '{"type":"event_msg","payload":{"type":"user_message","message":"Hello"}}');
  db.prepare("INSERT INTO threads VALUES(?,?,?,?)").run(ids.codex, "/wrong", "model", path);
  const grok = join(f.root, "grok", scope)
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-/, "");
  put(
    join(f.home, ".grok/agent-host/projects", grok, "agent-transcripts", ids.grok, ids.grok + ".jsonl"),
    '{"role":"assistant","content":"Hi"}',
  );
  const dsh = "-" + join(f.root, "dsh", scope).replaceAll("/", "-") + "--";
  put(
    join(f.home, ".dsh/sessions", dsh, ids.dsh, "session.v4.jsonl.zstd"),
    zstdCompressSync(Buffer.from('{"type":"user/message","data":{"content":"Hello"}}')),
  );
  assert.equal(catalog(f.ctx).sessions.filter((s) => s.available).length, 2);
  db.prepare("UPDATE threads SET cwd=?").run(cwd);
  for (const row of catalog(f.ctx).sessions) {
    assert.equal(row.available, true);
    assert.equal(readMessages(catalog(f.ctx, row.key)).messages.length, 1);
  }
});

const collector = (home) => ({
  env: { HOME: home, PATH: "/usr/bin:/bin" },
  input: readFileSync(new URL("../worker.sh", import.meta.url), "utf8") + "\necho done\n",
  encoding: "utf8",
});

test("worker collector returns only markers and ids, including removed project paths", (t) => {
  const f = fixture();
  t.after(f.close);
  const home = join(f.home, "worker"),
    cwd = "/data/test repo 'quoted'";
  put(join(home, ".config/cli-remote/node-id"), f.worker);
  const dir = join(home, ".local/state/cli-remote/codex", digest(["center", f.center, f.worker, cwd]));
  put(join(dir, ".project"), cwd);
  put(join(dir, randomUUID() + ".jsonl"), "DO NOT TRANSMIT");
  const report = execFileSync("/bin/sh", ["-s"], collector(home));
  assert.ok(!report.includes("DO NOT TRANSMIT"));
  assert.equal(importWorker(f.ctx, report).matched, 1);
  assert.equal(catalog(f.ctx).sessions[0].cwd, cwd);
});

test("worker collector excludes misbound scopes, hard links and redirected parent directories", (t) => {
  const f = fixture();
  t.after(f.close);
  const home = join(f.home, "worker");
  const config = join(home, ".config/cli-remote/node-id");
  const state = join(home, ".local/state/cli-remote");
  put(config, f.worker + "\n");
  function entry(backend, cwd) {
    const scope = digest(["center", f.center, f.worker, cwd]);
    const dir = join(state, backend, scope);
    put(join(dir, ".project"), cwd);
    put(join(dir, ".scope"), backend + "/" + scope);
    return dir;
  }
  const good = randomUUID();
  put(join(entry("codex", "/valid"), good + ".jsonl"), "unread");
  const wrong = entry("codex", "/wrong");
  put(join(wrong, ".scope"), "codex/" + "0".repeat(64));
  put(join(wrong, randomUUID() + ".jsonl"), "unread");
  const linked = entry("grok", "/linked");
  linkSync(join(linked, ".project"), join(home, "other-marker"));
  put(join(linked, randomUUID() + ".jsonl"), "unread");
  const hidden = entry("grok", "/hidden");
  put(join(home, "other-file"), "unread");
  linkSync(join(home, "other-file"), join(hidden, randomUUID() + ".jsonl"));
  put(join(entry("dsh", "/redirect"), randomUUID() + ".jsonl"), "unread");
  renameSync(join(state, "dsh"), join(home, "redirect"));
  symlinkSync(join(home, "redirect"), join(state, "dsh"));
  const cc = entry("cc", "/cc");
  put(join(home, "cc-root", "a".repeat(64), "projects/local", randomUUID() + ".jsonl"), "unread");
  symlinkSync(join(home, "cc-root"), join(cc, "runtimes"));

  const report = execFileSync("/bin/sh", ["-s"], collector(home));
  const sessions = report.split("\n").filter((row) => row.startsWith("session\t"));
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].split("\t")[4], good);
  for (const path of ["/wrong", "/linked", "/redirect"])
    assert.ok(!report.includes(Buffer.from(path).toString("base64")));
  assert.equal(importWorker(f.ctx, report).matched, 1);

  unlinkSync(config);
  symlinkSync(join(home, "other-file"), config);
  const invalid = spawnSync("/bin/sh", ["-s"], collector(home));
  assert.notEqual(invalid.status, 0);
  assert.equal(invalid.stdout, "");
});
