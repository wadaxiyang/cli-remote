// Compare a live reattachment with expiry using the daemon's own retention
// setting. Default is the production window. No model or vendor login.
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { laboratory } from "../test/e2e/reliability";
import { until } from "../test/e2e/transport";

const requested = process.env.SOAK_LINGER_MS;
if (requested && (!Number.isSafeInteger(+requested) || +requested < 30000 || +requested > 3600000))
  throw Error("SOAK_LINGER_MS must be 30000..3600000");
if (process.env.CLI_REMOTE_TEST_BIN) throw Error("run the source fixture");
const real = process.env.CLI_REMOTE_TEST_SSH === "1";
let stage = "setup";

async function run() {
  const lab = await laboratory(real, requested ? { CLI_REMOTE_LINGER_MS: requested } : {});
  const a = lab.worker(0), b = lab.worker(1);
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.once("SIGINT", stop).once("SIGTERM", stop);
  const start = performance.now();
  const emit = (event: string, data: object) =>
    console.log(JSON.stringify({ event, ms: Math.round(performance.now() - start), ...data }));
  const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: "text", text }] });
  try {
    const { lingerMs } = await lab.status();
    emit("start", { utc: new Date().toISOString(), lingerMs, real });
    const [live, expiring] = await Promise.all([a.open("grok"), b.open("dsh")]);
    const first = (await live.call("session/new", { cwd: a.work, mcpServers: [] })).sessionId;
    const second = (await expiring.call("session/new", { cwd: b.work, mcpServers: [] })).sessionId;
    await expiring.call("session/prompt", prompt(second, "inspect"));
    const original = (await lab.status()).instances;
    assert.equal(original.length, 2);
    const execution = join(b.work, "executions");
    writeFileSync(join(b.work, "marker"), "ok");
    // Only these two deliberately held prompts span the retention window.
    const waiting = live.call("session/prompt", prompt(first, "wait"), lingerMs + 15000);
    void waiting.catch(() => {});
    await until("waiting for simulated model", () => existsSync(join(lab.center, "waiting")));
    const interrupted = expiring.call("session/prompt", prompt(second, "probe"), lingerMs + 15000)
      .then(() => false, e => String(e.message).includes("not resent"));
    await until("worker append", () => existsSync(execution));
    stage = "detach";
    await Promise.all([a.cut(true), b.cut(true)]);
    await until("two detached", async () => (await lab.status()).instances.filter(i => i.state === "detached").length === 2);
    const detached = performance.now();
    await delay(lingerMs / 2, undefined, { signal: interrupt.signal });
    stage = "cancel";
    live.send({ method: "session/cancel", params: { sessionId: first } });
    const resumed = performance.now();
    a.online();
    assert.equal((await waiting).stopReason, "cancelled");
    const after = (await lab.status()).instances;
    assert.equal(after.length, 2);
    assert.ok(after.every(i => original.some(o => o.id === i.id && o.pid === i.pid)));
    assert.equal(a.connection()?.reconnects, 1);
    emit("live", { offlineMs: Math.round(resumed - detached), recoveryMs: Math.round(performance.now() - resumed) });
    stage = "expiry";
    await until("retention expiry", async () => {
      interrupt.signal.throwIfAborted();
      return (await lab.status()).instances.length === 1;
    }, lingerMs / 2 + 5000);
    const attempts = b.connection()?.attempts;
    assert.ok(attempts > 1);
    b.online();
    assert.ok(await interrupted);
    assert.equal((await lab.status()).instances.length, 1);
    stage = "history";
    const ready = performance.now();
    assert.equal((await expiring.call("session/prompt", prompt(second, "inspect"))).stopReason, "end_turn");
    const final = (await lab.status()).instances;
    assert.equal(final.length, 2);
    assert.equal(final.filter(i => original.some(o => o.id === i.id)).length, 1);
    assert.equal(readFileSync(execution, "utf8"), b.work + "\n");
    assert.equal(readFileSync(join(lab.center, "roles"), "utf8"), "0000");
    assert.equal(expiring.messages.length, 0);
    emit("expired", { attempts, historyMs: Math.round(performance.now() - ready), executions: 1 });
    stage = "close";
    await Promise.all([live.close(), expiring.close()]);
    await until("reap", async () => {
      const s = await lab.status();
      return !s.instances.length && !s.closing;
    });
  } finally {
    a.online();
    b.online();
    try { await lab.close(); }
    finally { process.off("SIGINT", stop).off("SIGTERM", stop); }
  }
  emit("done", { utc: new Date().toISOString() });
}
await run().catch(() => {
  console.error(JSON.stringify({ event: "failed", stage }));
  process.exitCode = 1;
});
