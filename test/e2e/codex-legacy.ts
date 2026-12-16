import assert from "node:assert/strict";
import { join } from "node:path";
import { writeFileSync, readFileSync, rmSync, symlinkSync, statSync } from "node:fs";
import { legacyThread } from "../../src/codex/legacy";
import { rememberCenter } from "../../src/machine";
import { Sessions } from "../../src/sessions";
import { home } from "../../src/platform";
import { pathToFileURL } from "node:url";
import { Bridge } from "../../src/codex/bridge";
import { workerCodex } from "../../src/compatibility";
import type { Frame } from "../../src/wire";

assert.equal(home, process.argv[2]);
assert.equal(statSync(home).isDirectory(), true);
const center = crypto.randomUUID(), id = crypto.randomUUID();
const old = new Sessions("codex", "box", home);
const source = join(old.dir, id + ".jsonl");
const first = { type: "thread", id, cwd: home };
old.record(id, first);
old.record(id, { type: "userMessage", text: "x".repeat(150000) });
const bytes = readFileSync(source);
process.env.CLI_REMOTE_CENTER_ID = center;
const current = new Sessions("codex", "box", home);
const output = join(current.dir, id + ".jsonl");
const prepare = () => legacyThread(current, id);
assert.equal(prepare(), undefined);
rememberCenter("box", center);
rememberCenter("other", center);
assert.equal(legacyThread(new Sessions("codex", "other", home), id), undefined);
const worker = join(home, ".config/cli-remote/node-id");
const saved = readFileSync(worker);
writeFileSync(worker, crypto.randomUUID());
assert.equal(prepare(), undefined);
writeFileSync(worker, saved);
const verify = prepare()!;
rememberCenter("box", crypto.randomUUID());
assert.equal(verify(), false);
rememberCenter("box", center);
const changed = prepare()!;
writeFileSync(source, JSON.stringify({ ...first, cwd: "/" }) + "\n");
assert.equal(changed(), false);
assert.equal(prepare(), undefined);
writeFileSync(source, JSON.stringify({ ...first, id: crypto.randomUUID() }) + "\n");
assert.equal(prepare(), undefined);
rmSync(source);
symlinkSync(worker, source);
assert.equal(prepare(), undefined);
rmSync(source);
writeFileSync(source, bytes);
const marker = join(old.dir, ".project");
writeFileSync(marker, "/");
assert.equal(prepare(), undefined);
rmSync(marker);
// A stale or overly broad list reply must never authorize another thread or
// leak its preview. The agent cannot start a turn while verification is pending.
const remote: Frame[] = [], client: Frame[] = [];
const bridge = new Bridge(current, { url: "ws://127.0.0.1", token: "fixture" },
  f => remote.push(f), f => client.push(f), e => { throw e; }, () => {});
bridge.fromClient({ id: 0, method: "initialize" });
bridge.fromServer({ id: 0, result: { userAgent: "cli-remote/" + workerCodex } });
bridge.fromServer({ id: remote.at(-1)!.id, result: {} });
bridge.fromServer({ id: remote.at(-1)!.id, result: { cwd: pathToFileURL(home).href } });
for (const data of [
  [{ id: crypto.randomUUID(), cwd: home, preview: "PRIVATE" }],
  [{ id, cwd: "/", preview: "PRIVATE" }],
  [{ id, cwd: home }, { id, cwd: home }],
]) {
  bridge.fromClient({ id: 1, method: "thread/resume", params: { threadId: id, cwd: home } });
  const query = remote.at(-1)!;
  assert.equal(query.method, "thread/list");
  assert.deepEqual(query.params, { includedThreadIds: [id], cwd: home, archived: false, modelProviders: [] });
  assert.equal(bridge.idle, false);
  bridge.fromClient({ id: 2, method: "turn/start", params: { threadId: id } });
  assert.equal(remote.at(-1), query);
  bridge.fromServer({ id: query.id, result: { data } });
  assert.equal(client.at(-1)?.id, 1);
  assert.ok(client.at(-1)?.error);
  assert.equal(bridge.idle, true);
  assert.equal(current.owns(id), false);
  assert.ok(!JSON.stringify(client).includes("PRIVATE"));
}

const concurrent = prepare()!;
assert.equal(current.owns(id), false);
assert.equal(prepare()!(), true);
assert.deepEqual(readFileSync(output), bytes);
assert.equal(statSync(output).mode & 0o777, 0o600);
writeFileSync(output, "newer");
assert.throws(concurrent, { code: "EEXIST" });
assert.equal(readFileSync(output, "utf8"), "newer");
assert.deepEqual(readFileSync(source), bytes);
