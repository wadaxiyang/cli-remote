import assert from "node:assert/strict";
import { chmodSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { accessToken, web } from "../server.mjs";
import { fixture } from "./fixture.mjs";

test("only a private access file can explicitly enable loopback access without a token", (t) => {
  const f = fixture();
  t.after(f.close);
  const dir = f.ctx.dir;
  const file = join(dir, "access");
  assert.match(accessToken(dir), /^[0-9a-f]{64}$/);
  assert.throws(() => web(f.ctx, undefined));
  assert.throws(() => web(f.ctx, ""));
  writeFileSync(file, "loopback\n", { mode: 0o600 });
  assert.equal(accessToken(dir), null);
  chmodSync(file, 0o644);
  assert.throws(() => accessToken(dir));
  chmodSync(file, 0o600);
  writeFileSync(file, "unknown");
  assert.throws(() => accessToken(dir));
  writeFileSync(file, "token\n");
  assert.match(accessToken(dir), /^[0-9a-f]{64}$/);
  unlinkSync(file);
  symlinkSync(join(dir, "missing"), file);
  assert.throws(() => accessToken(dir));
});

test("direct mode opens the list and detail without credentials and keeps request restrictions", async (t) => {
  const f = fixture();
  t.after(f.close);
  const server = web(f.ctx, null);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  assert.match(await (await fetch(url)).text(), /<body data-loopback>/);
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
});
