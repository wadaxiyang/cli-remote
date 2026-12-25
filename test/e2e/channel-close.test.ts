import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connections } from "./client";
import { laboratory } from "./reliability";
import { nativeModels } from "./native-models";
import { until } from "./transport";

// Disable only the attach door. An independent SSH cleanup can still
// contact this fixture's daemon and release the detached instance.
for (const backend of ["grok", "dsh", "codex", "cc"] as const)
test(backend + " close during reconnect joins the final SSH cleanup", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const worker = lab.worker(0);
  let models: ReturnType<typeof nativeModels> | undefined;
  try {
    if (backend === "cc" || backend === "codex") models = nativeModels(lab.center);
    const peer = await worker.open(backend, false);
    await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
    await until("main channel", async () => {
      const { instances, closing } = await lab.status();
      return !closing && instances.length === 1 && !!instances[0]?.workerId;
    });
    const [original] = (await lab.status()).instances;
    await worker.cut(true);
    await until("detached", async () => (await lab.status()).instances[0]?.state === "detached");
    expect((await lab.status()).instances[0]?.id).toBe(original!.id);
    // Assert immediately after the actual ACP client exits. Waiting for a
    // subsequent daemon poll to pass would mask an orphaned SSH process.
    await peer.close();
    expect((await lab.status()).instances).toHaveLength(0);
    // Transport failures are retained for five minutes. As in the
    // maintenance test, age this one record and check the real cleanup.
    const record = worker.connection();
    expect(record).toMatchObject({ backend, state: "failed", workerId: original!.workerId });
    expect(record.attempts).toBeGreaterThan(0);
    expect(connections(worker.work, worker.env)).toMatchObject([{ id: record.id, state: "failed" }]);
    const path = join(worker.home, ".local/state/cli-remote/connections", record.id + ".json");
    writeFileSync(path, JSON.stringify({ ...record, changed: Date.now() - 301_000 }));
    expect(connections(worker.work, worker.env)).toEqual([]);
    expect(existsSync(path)).toBeFalse();
    expect(worker.connection()).toBeUndefined();
    expect(models?.ok() ?? true).toBeTrue();
  } finally {
    worker.online();
    try { await lab.close(); }
    finally { models?.close(); }
  }
}, 15_000);

test("a failed cleanup while fully offline expires just that instance without replaying the blocked result", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1", { CLI_REMOTE_LINGER_MS: "3000" });
  const a = lab.worker(0), b = lab.worker(1, a.work);
  try {
    writeFileSync(join(a.home, "split-enabled"), "");
    writeFileSync(join(a.work, "marker"), crypto.randomUUID());
    const client = await a.open("dsh", async () => {
      writeFileSync(join(a.home, "hold-result"), "");
      return true;
    });
    const sibling = await b.open("grok", false);
    const { sessionId } = await client.call("session/new", { cwd: a.work, mcpServers: [] });
    const other = await sibling.call("session/new", { cwd: b.work, mcpServers: [] });
    const instances = (await lab.status()).instances;
    expect(instances).toHaveLength(2);
    const survivor = instances.find(i => i.workerId === b.connection().workerId)!;
    expect(survivor?.pid).toBeGreaterThan(1);
    const blocked = client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "probe" }] })
      .then(result => result.stopReason, () => "disconnected");
    const file = join(a.work, "executions");
    await until("blocked result", () => existsSync(join(a.home, "held")) && existsSync(file));
    expect(readFileSync(file, "utf8")).toBe(a.work + "\n");
    await a.cut(true);
    await until("detached", async () => (await lab.status()).instances.some(i => i.state === "detached"));
    writeFileSync(join(a.home, "unreachable"), "");
    await client.close();
    expect(["cancelled", "disconnected"]).toContain(await blocked);
    expect(existsSync(join(a.home, "cleanup-failed"))).toBeTrue();
    expect((await lab.status()).instances).toHaveLength(2);
    await until("only sibling left", async () => {
      const { instances, closing } = await lab.status();
      return !closing && instances.length === 1;
    });
    expect((await lab.status()).instances).toMatchObject([{ id: survivor.id, pid: survivor.pid, state: "running" }]);
    const result = await sibling.call("session/prompt", { sessionId: other.sessionId, prompt: [{ type: "text", text: "inspect" }] });
    expect(result.stopReason).toBe("end_turn");
    expect(sibling.messages).toBeEmpty();
    expect(readFileSync(file, "utf8")).toBe(a.work + "\n");
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("00");
  } finally { a.online(); await lab.close(); }
}, 15000);
