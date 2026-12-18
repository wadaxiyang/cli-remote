import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLogin, loginAlert, loginMonitor } from "../server/claude-login";
import { connectionSchema, type ClaudeLogin } from "../shared/settings";

const day = 86_400_000;
const current = () => connectionSchema.parse({ host: "center", ccLoginAlerts: true });

test("Claude sign-in checks use the actual launcher, configured SSH and only return safe fields", async t => {
  const dir = mkdtempSync(join(tmpdir(), "cc-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = { ...current(), sshCommand: "ssh -p 1234", command: join(dir, "worker") };
  const probe = async (version: string, data: string, code = 0) => {
    writeFileSync(c.command, `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "--version" && process.env.CLI_REMOTE_PIN==="1") console.log(${JSON.stringify(version)});
else if (args === "cc --host center --cli auth status" && process.env.CLI_REMOTE_SSH==="ssh -p 1234") {
  console.log(${JSON.stringify(data)});
  process.exitCode = ${code};
} else process.exit(2);`, { mode: 0o700 });
    return checkLogin(c, c.host, new AbortController().signal);
  };
  const expires = "2027-01-15T10:17:29.975Z";
  const report = JSON.stringify({ loggedIn: true, loginExpiresAt: expires, email: "private", orgId: "private" });
  assert.deepEqual(await probe("0.2.3", report), { state: "signedIn", expiresAt: Date.parse(expires) });
  assert.deepEqual(await probe("0.2.2", '{"loggedIn":false}', 1), { state: "oldLauncher" });
  assert.deepEqual(await probe("0.3.0", '{"loggedIn":false}', 1), { state: "signedOut" });
  assert.deepEqual(await probe("0.3.0", '{"loggedIn":true,"expiresAt":1}'), { state: "signedIn" });
  for (const data of ["ssh failed", "{}", '{"loggedIn":"false"}', '{"loggedIn":true,"loginExpiresAt":"bad"}', report]) {
    assert.deepEqual(await probe("0.2.3", data, 1), { state: "unavailable" });
  }
});

test("Claude login reminders consider only the sign-in deadline and explicit logout", () => {
  const now = Date.now();
  for (const [days, level] of [[8, undefined],[7,"7d"],[3,"3d"],[1,"1d"],[0,"expired"],[-1,"expired"]] as const) {
    assert.equal(loginAlert({ state: "signedIn", expiresAt: now + day * days }, now), level);
  }
  assert.equal(loginAlert({ state: "signedOut" }, now), "signedOut");
  for (const state of ["signedIn","unavailable","oldLauncher","disabled"] as const) {
    assert.equal(loginAlert({ state }, now), undefined);
  }
});

test("Claude reminders are independent, shared, retried and deduplicated per deadline and stage", async t => {
  const c = current();
  assert.equal(connectionSchema.parse({}).ccLoginAlerts, false);
  assert.equal(c.alerts, false);
  let calls = 0;
  let login: ClaudeLogin = { state: "signedIn", expiresAt: Date.now() + 6 * day };
  const notifications: string[] = [];
  const monitor = loginMonitor(async () => c, async n => {
    notifications.push(JSON.stringify(n));
    if (notifications.length === 1) return {status:"rate_limited"};
    if (notifications.length === 2) return {status:"suppressed",reason:"focused"};
    return {status:"sent",notificationId:"id"};
  }, async () => { calls++; return login; });
  t.after(monitor.close);
  await Promise.all([monitor.refresh(), monitor.refresh()]);
  assert.equal(calls, 1);
  await monitor.refresh();
  await monitor.refresh();
  await monitor.refresh();
  assert.equal(notifications.length, 3);
  assert.deepEqual(JSON.parse(notifications[0]).open, {type:"screen",screenId:"overview"});
  assert.ok(!notifications[0].includes(c.host));
  const first = login;
  login = {state:"unavailable"};
  await monitor.refresh();
  login = first;
  await monitor.refresh();
  assert.equal(notifications.length, 3);
  login = {state:"signedIn",expiresAt:Date.now()+2*day};
  await monitor.refresh();
  login = {state:"signedOut"};
  await monitor.refresh();
  await monitor.refresh();
  assert.equal(notifications.length, 5);
  login = {state:"signedIn",expiresAt:Date.now()+28*day};
  await monitor.refresh();
  login = {state:"signedOut"};
  await monitor.refresh();
  assert.equal(notifications.length, 6);
});

test("disabling CC or changing settings cancels outstanding checks without stale notifications", async t => {
  const c = current();
  c.ccLoginAlerts = false;
  let calls = 0, sent = 0;
  let resolve!: (value: ClaudeLogin) => void;
  const monitor = loginMonitor(async () => c, async () => { sent++; return {status:"deduplicated"}; },
    async () => { calls++; return new Promise<ClaudeLogin>(r => resolve = r); });
  t.after(monitor.close);
  await monitor.refresh(true);
  assert.equal(calls, 0);
  c.ccLoginAlerts = true;
  const pending = monitor.refresh();
  await new Promise(r => setImmediate(r));
  c.cc = false;
  monitor.invalidate();
  resolve({state:"signedOut"});
  assert.equal((await pending).state, "unavailable");
  assert.equal((await monitor.refresh()).state, "disabled");
  assert.equal(calls, 1);
  assert.equal(sent, 0);
});
