import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { healthMonitor } from "../server/health";
import type { HealthEvent } from "../shared/settings";

const worker = { role: "worker" as const, host: "center", version: "1", centerVersion: "1", centerDaemon: true };
const start = 1_800_000_000_000;
function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  return async (ms = 0) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

test("a single daemon shares completed and pending checks, including explicit refreshes", async t => {
  const tick = clock(t);
  let calls = 0;
  const monitor = healthMonitor(async () => { calls++; return { worker }; });
  t.after(monitor.close);
  const a: HealthEvent[] = [], b: HealthEvent[] = [];
  monitor.subscribe("sidebar", async event => { a.push(event); });
  await tick(0);
  await tick(20_000);
  monitor.subscribe("quick", async event => { b.push(event); });
  assert.equal(calls, 1);
  assert.deepEqual(b, [{ worker, checkedAt: start, checking: false }]);
  const first = monitor.refresh();
  assert.equal(first, monitor.refresh());
  assert.equal(calls, 2);
  assert.equal(b.at(-1)?.checking, true);
  await first;
  assert.deepEqual(a.at(-1), b.at(-1));
  assert.equal(b.at(-1)?.checkedAt, start + 20_000);
});

test("sidebar sleeps five minutes, management checks every minute and closing it restores idle cadence", async t => {
  const tick = clock(t);
  let calls = 0;
  const monitor = healthMonitor(async () => { calls++; return { worker }; });
  t.after(monitor.close);
  const stop = monitor.subscribe("sidebar", async () => {});
  await tick();
  await tick(299_999);
  assert.equal(calls, 1);
  await tick(1);
  assert.equal(calls, 2);
  const panel = monitor.subscribe("dashboard", async () => {});
  await tick(59_999);
  assert.equal(calls, 2);
  await tick(1);
  assert.equal(calls, 3);
  panel();
  await tick(299_999);
  assert.equal(calls, 3);
  await tick(1);
  assert.equal(calls, 4);
  stop();
  await tick(600_000);
  assert.equal(calls, 4);
  monitor.subscribe("sidebar", async () => {});
  await tick();
  assert.equal(calls, 5);
});

for (const view of ["quick", "draft"] as const) {
  test(view + " checks on entry after 30 seconds and leaves fresh data alone", async t => {
    const tick = clock(t);
    let calls = 0;
    const monitor = healthMonitor(async () => { calls++; return { worker }; });
    t.after(monitor.close);
    monitor.subscribe("sidebar", async () => {});
    await tick();
    await tick(29_999);
    monitor.subscribe(view, async () => {})();
    assert.equal(calls, 1);
    await tick(1);
    monitor.subscribe(view, async () => {});
    await tick();
    assert.equal(calls, 2);
    await tick(60_000);
    assert.equal(calls, view === "quick" ? 3 : 2);
  });
}

test("backoff is shared, caps at a minute and resets after recovery", async t => {
  const tick = clock(t);
  let calls = 0, offline = true;
  const monitor = healthMonitor(async () => {
    calls++;
    if (calls === 1) throw new Error("private");
    if (calls === 2) return { worker: { ...worker, centerDaemon: false } };
    return offline ? { worker, error: "remote" } : { worker };
  });
  t.after(monitor.close);
  const events: HealthEvent[] = [];
  monitor.subscribe("sidebar", async e => { events.push(e); });
  await tick();
  assert.deepEqual(events.at(-1), { checkedAt: start, error: "local", checking: false });
  for (const delay of [15_000, 30_000, 60_000, 60_000]) {
    const previous = calls;
    await tick(delay - 1);
    monitor.subscribe("quick", async () => {})();
    assert.equal(calls, previous);
    await tick(1);
    assert.equal(calls, previous + 1);
  }
  offline = false;
  await tick(60_000);
  assert.equal(calls, 6);
  await tick(299_999);
  assert.equal(calls, 6);
  offline = true;
  await tick(1);
  await tick(15_000);
  assert.equal(calls, 8);
});

test("settings changes discard pending readings and an old host cannot repopulate the cache", async t => {
  const tick = clock(t);
  let finish!: (value: { worker: typeof worker }) => void;
  const slow = new Promise<{ worker: typeof worker }>(resolve => { finish = resolve; });
  let calls = 0;
  const monitor = healthMonitor(async () => ++calls === 1 ? slow : { worker: { ...worker, host: "new" } });
  const events: HealthEvent[] = [];
  monitor.subscribe("dashboard", async event => { events.push(event); });
  const oldRequest = monitor.refresh();
  monitor.invalidate();
  await tick();
  finish({ worker });
  assert.equal((await oldRequest).worker, undefined);
  await tick();
  assert.equal(events.at(-1)?.worker?.host, "new");
  assert.ok(!events.some(event => event.worker?.host === "center"));
  monitor.close();
  await tick(300_000);
  assert.equal(calls, 2);
});
