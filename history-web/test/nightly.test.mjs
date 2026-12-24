import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fixture } from "./fixture.mjs";
import { startWeb } from "./web-fixture.mjs";
import { defaults, openNightly } from "../nightly.mjs";
import { cities, currentWindow, due, instant, dayMs } from "../public/schedule.js";

const task = {
  name: "review",
  model: "",
  prompts: ["first", "second"],
  minutes: null,
  time: "",
  frequency: "once",
  keep: false,
};
const change = (scheduler, data) => scheduler.change({ ...data, revision: scheduler.snapshot().revision });
const enable = (s, settings = {}) =>
  change(s, { action: "settings", settings: { ...defaults, enabled: true, ...settings } });
const add = (s, overrides = {}) => change(s, { action: "create", task: { ...task, ...overrides } });

test("Shanghai dates stay fixed through year boundaries and separate North American DST transitions", () => {
  assert.deepEqual(
    cities(instant("2027-01-01", "02:00")).map((p) => [p.day, p.time]),
    [
      ["2027-01-01", "02:00"],
      ["2026-12-31", "10:00"],
      ["2026-12-31", "13:00"],
    ],
  );
  assert.deepEqual(
    cities(instant("2027-07-01", "02:00")).map((p) => p.time),
    ["02:00", "11:00", "14:00"],
  );
  assert.deepEqual(
    cities(instant("2027-03-14", "16:00")).map((p) => p.zone),
    ["UTC+8", "UTC-8", "UTC-4"],
  );
  const settings = { start: "23:00", end: "04:00" };
  const w = currentWindow(instant("2027-01-01", "01:00"), settings);
  assert.equal(w.day, "2026-12-31");
  assert.equal(due({ frequency: "weekly", days: [4], time: "01:30" }, w), instant("2027-01-01", "01:30"));
  assert.equal(due({ frequency: "weekly", days: [5] }, w), undefined);
  assert.equal(due({ frequency: "interval", interval: 2, anchor: "2026-12-30" }, w), undefined);
  assert.equal(currentWindow(w.end, settings).day, "2027-01-01");
});

test("disabled by default, queued first, serialized across services, durable claims and repeat context", async (t) => {
  const f = fixture(),
    calls = [];
  let now = instant("2027-01-01", "02:01");
  const session = randomUUID();
  const open = () =>
    openNightly(
      f.ctx,
      async (_, job, signal, progress) => {
        calls.push(job);
        progress("done");
        return { session };
      },
      () => now,
    );
  const s = open(),
    other = open();
  t.after(async () => {
    await s.close();
    await other.close();
    f.close();
  });
  add(s, { frequency: "daily", keep: true });
  add(s, { name: "a" });
  add(s, { name: "b" });
  assert.throws(() => s.change({ action: "create", revision: 0, task }));
  assert.throws(() => add(s, { time: "09:00" }));
  assert.throws(() => add(s, { prompts: [" "] }));
  const [a, b, daily] = s.snapshot().tasks;
  for (const id of [a.id, b.id, daily.id]) {
    assert.equal(statSync(join(f.root, "nightly", f.ctx.center, id)).mode & 0o777, 0o700);
  }
  change(s, { action: "move", id: b.id, to: a.id });
  await s.tick();
  assert.equal(calls.length, 0);
  enable(s, { limit: 2 });
  const first = s.tick();
  assert.equal(other.tick(), undefined);
  assert.throws(() => change(other, { action: "run", id: daily.id }));
  await first;
  await other.tick();
  await s.tick();
  assert.deepEqual(
    calls.map((c) => c.task),
    [b.id, a.id],
  );
  assert.equal(s.snapshot().tasks.length, 1);
  assert.equal(s.snapshot().blocked, "limit");
  assert.throws(() => change(s, { action: "run", id: daily.id }), /上限/);
  now += dayMs;
  await s.tick();
  await other.tick();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].resume, null);
  now += dayMs;
  await other.tick();
  assert.equal(calls[3].resume, session);
  assert.equal(s.snapshot().tasks[0].session, undefined);
  assert.deepEqual(s.report(s.snapshot().runs[0].id).results, ["done"]);
  now += 31 * dayMs;
  await s.tick();
  assert.equal(s.snapshot().runs.length, 1);
});

test("preflight defers safely, partial failures pause and a crashed service never replays a claim", async (t) => {
  const f = fixture();
  let now = instant("2027-01-01", "02:01"),
    n = 0;
  const s = openNightly(
    f.ctx,
    async (_, job, signal, progress) => {
      if (!n++) return { blocked: "quota" };
      progress("partial");
      return { started: true, blocked: "quota" };
    },
    () => now,
  );
  t.after(async () => {
    await s.close();
    f.close();
  });
  add(s);
  enable(s);
  await s.tick();
  await s.tick();
  assert.equal(n, 1);
  assert.equal(s.snapshot().runs.length, 0);
  now += 901000;
  await s.tick();
  assert.equal(s.snapshot().tasks[0].paused, true);
  assert.equal(s.snapshot().runs[0].state, "quota");
  add(s, { name: "crash" });
  const id = s.snapshot().tasks[1].id;
  const db = new DatabaseSync(join(f.ctx.dir, "nightly.sqlite"));
  db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,NULL,?,'running',?,?,?)").run(
    randomUUID(),
    f.ctx.center,
    id,
    "2027-01-01",
    now,
    2147483647,
    "crash",
    "sonnet",
    "{}",
  );
  db.close();
  now += dayMs;
  await s.tick();
  assert.equal(s.snapshot().tasks[1].paused, true);
  assert.equal(s.snapshot().runs.find((r) => r.task === id).state, "interrupted");
  assert.equal(n, 2);
});

test("nightly API requires login, same-origin JSON writes and daemon progress for reports", async (t) => {
  const f = fixture();
  t.after(f.close);
  const service = await startWeb(t, f.ctx);
  const daemon = createServer((socket) => {
    socket.once("data", (b) => {
      const { nightly } = JSON.parse(b);
      assert.equal(nightly.center, f.ctx.center);
      assert.deepEqual(nightly.prompts, task.prompts);
      socket.write('{"started":true}\n{"result":"first"}\n');
      socket.end('{"result":"second"}\n' + JSON.stringify({ session: randomUUID() }) + "\n");
    });
  });
  await new Promise((r) => daemon.listen(join(f.root, "daemon.sock"), r));
  t.after(() => daemon.close());
  const url = service.url + "/api/nightly";
  const auth = await service.setup();
  assert.equal((await fetch(url)).status, 401);
  const post = (data, headers) => service.post("nightly", data, { ...auth, ...headers });
  const data = { action: "create", revision: 0, task };
  for (const headers of [
    { origin: "null" },
    { origin: "https://example.org" },
    { "content-type": "text/plain" },
  ])
    assert.equal((await post(data, headers)).status, 403);
  assert.equal((await post({ ...data, task: { ...task, prompts: ["x".repeat(66000)] } })).status, 413);
  const q = await (await post(data)).json();
  assert.equal(q.tasks.length, 1);
  const result = await (await post({ action: "run", id: q.tasks[0].id, revision: q.revision })).json();
  assert.equal(result.runs[0].state, "running");
  for (let i = 0; i < 50; i++) {
    const latest = await (await fetch(url, { headers: auth })).json();
    if (latest.runs[0].state === "done") break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const report = url + "/" + result.runs[0].id;
  assert.equal((await fetch(report)).status, 401);
  assert.deepEqual(await (await fetch(report, { headers: auth })).json(), {
    prompts: task.prompts,
    results: ["first", "second"],
  });
});

test("missing daemon defers without direct execution, cancellation and shutdown never resubmit", async (t) => {
  const f = fixture();
  let now = instant("2027-03-01", "22:00");
  const offline = openNightly(f.ctx, undefined, () => now);
  enable(offline, { start: "23:00", end: "03:00" });
  add(offline, { time: "00:30" });
  now = instant("2027-03-02", "00:29");
  await offline.tick();
  assert.equal(offline.snapshot().blocked, "");
  now += 60000;
  await offline.tick();
  assert.equal(offline.snapshot().blocked, "daemon");
  assert.equal(offline.snapshot().runs.length, 0);
  await offline.close();

  const open = () =>
    openNightly(
      f.ctx,
      async (_, job, signal) => {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return { failed: "cancelled" };
      },
      () => now,
    );
  const s = open();
  const pending = s.tick();
  await Promise.resolve();
  const [running] = s.snapshot().runs;
  change(s, { action: "cancel", id: running.id });
  await pending;
  assert.equal(s.snapshot().runs[0].state, "cancelled");
  assert.equal(s.snapshot().tasks[0].paused, true);
  now += 1000;
  add(s);
  s.tick();
  await Promise.resolve();
  await s.close();
  const restored = open();
  t.after(async () => {
    await restored.close();
    f.close();
  });
  assert.equal(restored.snapshot().runs[0].state, "interrupted");
  assert.equal(restored.tick(), undefined);
  assert.ok(restored.snapshot().tasks.every((t) => t.paused));
});

test("custom directories persist, reset history on change, and never move or delete inputs", async (t) => {
  const f = fixture(), calls = [];
  let now = instant("2026-12-25", "02:00");
  const external = mkdtempSync(join(tmpdir(), "daily news-"));
  const s = openNightly(f.ctx, async (_, job) => {
    calls.push(job);
    return { session: randomUUID() };
  }, () => now);
  t.after(async () => {
    await s.close();
    rmSync(external, { recursive: true, force: true });
    f.close();
  });
  const home = f.ctx.home, project = join(home, "project");
  mkdirSync(project);
  symlinkSync(external, join(home, "link"));
  for (const directory of [true, ".", "/", home, f.root, "~/link", "~/link/sub", "~/../x", "~/absent"])
    assert.throws(() => add(s, { directory }), /中心机/);
  assert.throws(() => add(s, { search: "true" }));
  assert.equal(s.snapshot().tasks.length, 0);
  const draft = { ...task, keep: true, frequency: "daily", prompts: ["report-{{date}}"], search: true };
  add(s, { ...draft, directory: "~/project/" });
  enable(s);
  const [first] = s.snapshot().tasks;
  assert.equal(first.directory, project);
  assert.equal(first.directoryId, undefined);
  const edit = (directory) => change(s, { action: "edit", id: first.id, task: { ...draft, directory } });
  const run = async () => { await s.tick(); now += dayMs; return calls.at(-1); };
  const a = await run();
  assert.equal(a.directory, project);
  assert.equal(a.search, true);
  assert.deepEqual(a.prompts, ["report-2026-12-25"]);
  assert.deepEqual(s.report(s.snapshot().runs[0].id).prompts, a.prompts);
  edit(project);
  assert.ok((await run()).resume);
  edit(external);
  assert.equal((await run()).resume, null);
  writeFileSync(join(external, "keep.txt"), "ok");
  renameSync(project, project + "-old");
  edit("");
  const auto = await run();
  assert.equal(auto.directory, undefined);
  assert.equal(auto.resume, null);
  assert.ok(statSync(join(f.root, "nightly", f.ctx.center, first.id)).isDirectory());
  edit(external);
  edit("");
  change(s, { action: "delete", id: first.id });
  assert.equal(readFileSync(join(external, "keep.txt"), "utf8"), "ok");
});
