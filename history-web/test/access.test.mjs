import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { openAuth } from "../auth.mjs";
import { startWeb, credentials } from "./web-fixture.mjs";
import { fixture } from "./fixture.mjs";

test("only a private access file can explicitly enable loopback access without a token", (t) => {
  const f = fixture();
  t.after(f.close);
  const dir = f.ctx.dir;
  const file = join(dir, "access");
  const mode = () => {
    const auth = openAuth(f.ctx);
    try {
      return auth.mode();
    } finally {
      auth.close();
    }
  };
  assert.equal(mode(), "setup");
  writeFileSync(file, "loopback\n", { mode: 0o600 });
  assert.equal(mode(), "guest");
  chmodSync(file, 0o644);
  assert.throws(mode);
  chmodSync(file, 0o600);
  writeFileSync(file, "unknown");
  assert.throws(mode);
  writeFileSync(file, "token\n");
  assert.equal(mode(), "setup");
  unlinkSync(file);
  symlinkSync(join(dir, "missing"), file);
  assert.throws(mode);
});

test("direct mode opens the list and detail without credentials and keeps request restrictions", async (t) => {
  const f = fixture();
  t.after(f.close);
  writeFileSync(join(f.ctx.dir, "access"), "loopback\n", { mode: 0o600 });
  const { url, setup } = await startWeb(t, f.ctx);
  assert.match(await (await fetch(url)).text(), /<body data-access="guest">/);
  assert.equal((await fetch(url + "/api/nightly")).status, 403);
  const index = await fetch(url + "/api/index");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("cache-control"), /no-store/);
  const { sessions } = await index.json();
  const detail = url + "/api/sessions/" + sessions[0].key;
  assert.equal((await (await fetch(detail)).json()).messages.length, 2);
  assert.equal((await fetch(detail, { method: "POST" })).status, 405);
  for (const headers of [
    { Host: "example.com" },
    { Origin: "https://example.com" },
    { Origin: "http://127.0.0.1:543" },
    { "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "same-site" },
  ]) {
    const status = await new Promise((resolve, reject) => {
      get(detail, { headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 403);
  }
  const headers = await setup();
  assert.equal((await fetch(detail)).status, 401);
  assert.equal((await fetch(url + "/api/nightly", { headers })).status, 200);
});

test("only local account management can set or rotate credentials, revoking every login", async (t) => {
  const f = fixture();
  t.after(f.close);
  const { url, post, login } = await startWeb(t, f.ctx);
  const local = openAuth(f.ctx);
  t.after(() => local.close());
  const status = async (headers) => (await fetch(url + "/api/index", { headers })).status;
  assert.match(await (await fetch(url)).text(), /data-access="setup"/);
  assert.equal(await status(), 401);
  for (const route of ["setup", "password"]) assert.equal((await post(route, credentials)).status, 405);
  for (const password of ["1234", " ".repeat(5), "a".repeat(257)])
    await assert.rejects(local.setAccount(credentials.username, password), /5 至 256 个字符/);
  await local.setAccount(credentials.username, credentials.password);
  assert.equal((await post("login", credentials, { origin: "null" })).status, 403);
  const first = await login(),
    second = await login();
  assert.equal(await status(first), 200);
  assert.equal(await status({ authorization: first.authorization }), 401);
  assert.equal(await status({ cookie: first.cookie }), 401);
  assert.equal(await status({ ...first, cookie: second.cookie }), 401);
  const file = join(f.ctx.dir, "auth.sqlite");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const secret of [credentials.password, first.authorization.slice(7), first.cookie.split("=")[1]])
    assert.ok(!readFileSync(file).includes(secret));
  const replacement = { username: "new", password: "12345" };
  await local.setAccount(replacement.username, replacement.password);
  assert.equal(await status(first), 401);
  assert.equal(await status(second), 401);
  assert.equal((await post("login", credentials)).status, 401);
  const next = await login(replacement);
  assert.equal(await status(next), 200);
  assert.equal((await post("logout", {}, next)).status, 200);
  assert.equal(await status(next), 401);
});

test("reload and restart keep the original 12-hour deadline, with no sliding extension", async (t) => {
  const f = fixture();
  t.after(f.close);
  let now = Date.now();
  const { url, setup, stop } = await startWeb(t, f.ctx, () => now);
  const headers = await setup();
  const index = () => fetch(url + "/api/index", { headers: { ...headers, connection: "close" } });
  assert.deepEqual((await (await index()).json()).login, {
    username: credentials.username,
    remaining: 43200000,
  });
  await stop();
  await startWeb(t, f.ctx, () => now, Number(new URL(url).port));
  now += 43199999;
  assert.equal((await (await index()).json()).login.remaining, 1);
  now++;
  assert.equal((await index()).status, 401);
});

test("failed sign-ins are limited and the account recovers after a minute", async (t) => {
  const f = fixture();
  t.after(f.close);
  let now = Date.now();
  const { post, setup } = await startWeb(t, f.ctx, () => now);
  await setup();
  for (let i = 0; i < 5; i++)
    assert.equal((await post("login", { ...credentials, username: "other" })).status, 401);
  assert.equal((await post("login", credentials)).status, 429);
  now += 60000;
  assert.equal((await post("login", credentials)).status, 200);
});
