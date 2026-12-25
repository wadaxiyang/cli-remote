import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nativeModels } from "./native-models";
import { laboratory } from "./reliability";
import { until } from "./transport";

test("Claude cancels during SSH loss before a late approval can run the pending command", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const worker = lab.worker(0), requests: string[] = [];
  const decision = Promise.withResolvers<boolean>();
  let models: ReturnType<typeof nativeModels> | undefined;
  try {
    models = nativeModels(lab.center);
    // An auth status probe started at initialization can reach the
    // daemon during recovery. Attribute any extra instance by its PID.
    const cli = join(lab.center, ".local/bin/claude");
    const helpers = join(lab.center, "auth-pids");
    writeFileSync(helpers, "");
    renameSync(cli, cli + ".model");
    writeFileSync(cli, `#!/bin/sh
case " $* " in *" auth status "*) echo "$$" >> "$HOME/auth-pids" ;; esac
exec "$0.model" "$@"
`, { mode: 0o700 });
    const marker = crypto.randomUUID();
    writeFileSync(join(worker.work, "marker"), marker);
    const probe = models.start("cc", marker, worker.work);
    const peer = await worker.open("cc", id => {
      requests.push(id);
      return decision.promise;
    });
    const { sessionId } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
    const turn = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe.prompt }] });
    let stopped = false;
    void turn.then(() => { stopped = true; }, () => { stopped = true; });
    await until("manual approval", () => requests.length > 0);
    expect(requests).toEqual([sessionId]);
    await until("only the main Claude instance is attached", async () => {
      const { instances, closing } = await lab.status();
      return !closing && instances.length === 1 && !!instances[0]?.workerId;
    });
    const [original] = (await lab.status()).instances;
    expect(original?.pid).toBeGreaterThan(1);
    await worker.cut(true);
    peer.send({ method: "session/cancel", params: { sessionId } });
    await until("cancellation", () => stopped || worker.connection()?.pendingInputs > 0);
    expect(worker.connection()?.state).toBe("reconnecting");
    expect(existsSync(join(worker.work, "executions"))).toBeFalse();
    decision.resolve(true);
    worker.online();
    await until("reattach", () => worker.connection()?.state === "connected");
    expect((await turn).stopReason).toBe("cancelled");
    expect(worker.connection()?.reconnects).toBe(1);
    const extra = new Set<number>();
    await until("auth status cleanup", async () => {
      const { instances, closing } = await lab.status();
      const projects = instances.filter(i => i.workerId);
      if (projects.length !== 1 || projects[0]!.id !== original!.id || projects[0]!.pid !== original!.pid)
        throw Error("Claude project instance replaced or duplicated");
      for (const i of instances) if (!i.workerId) extra.add(i.pid!);
      return !closing && instances.length === 1;
    });
    const known = readFileSync(helpers, "utf8").trim().split("\n").map(Number);
    for (const pid of extra) expect(known).toContain(pid);
    const current = (await lab.status()).instances;
    expect(current).toHaveLength(1);
    expect(current[0]?.id).toBe(original?.id);
    expect(current[0]?.pid).toBe(original?.pid);
    await peer.close();
    expect(requests).toEqual([sessionId]);
    expect(models.ok()).toBeTrue();
    expect(probe.calls()).toBe(1);
    for (const dir of [worker.work, lab.center, original!.cwd])
      expect(existsSync(join(dir, "executions"))).toBeFalse();
  } finally {
    decision.resolve(false);
    worker.online();
    try { await lab.close(); }
    finally { models?.close(); }
  }
}, 30_000);
