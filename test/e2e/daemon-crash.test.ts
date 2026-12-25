import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { target } from "../../src/distribution/files";
import { codexPackage } from "../../src/distribution/runtime";
import { binary } from "./client";
import { nativeModels } from "./native-models";
import { laboratory } from "./reliability";
import { until } from "./transport";

// The native CLIs are talking only to the fixture's loopback model. Lose
// the daemon after the worker side effect but before the tool can reply.
for (const backend of ["cc", "codex"] as const)
test(backend + " daemon death cannot continue an unobserved model turn or repeat work", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const w = lab.worker(0), path = join(w.work, "marker"), file = join(w.work, "executions");
  let models: ReturnType<typeof nativeModels> | undefined;
  let reads: ReturnType<typeof import("./read-counter").readCounter> | undefined;
  try {
    models = nativeModels(lab.center);
    if (backend === "codex") {
      const archive = process.env.CLI_REMOTE_TEST_ARCHIVE;
      if (binary && archive) {
        const cache = join(lab.center, ".cli-remote/packages");
        mkdirSync(cache, { recursive: true });
        copyFileSync(archive, join(cache, codexPackage(target()).name));
      }
      reads = (await import("./read-counter")).readCounter(path);
    }
    const marker = crypto.randomUUID();
    writeFileSync(path, marker);
    const peer = await w.open(backend, backend === "cc");
    const { sessionId, modes } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    if (backend === "codex") expect(modes.currentModeId).toBe("read-only");
    const original = (await lab.status()).instances.find(i => i.workerId);
    expect(original?.pid).toBeGreaterThan(1);
    const probe = models.start(backend, marker, w.work);
    const response = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe.prompt }] })
      .then(() => "unexpected success", () => "rejected");
    await until("worker tool", () => reads ? reads.count() > 0 : existsSync(file) && readFileSync(file, "utf8").length > 0);
    await w.cut(true);
    await until("detached project", async () => (await lab.status()).instances.some(i =>
      i.id === original!.id && i.state === "detached"));
    expect(probe.calls()).toBe(1);
    await lab.crash();
    await lab.start();
    w.online();
    expect(await response).toBe("rejected");
    expect(peer.hasDiagnostic("session not found")).toBeTrue();
    expect(peer.messages).not.toContain(marker);
    expect((await lab.status()).instances.filter(i => i.workerId)).toHaveLength(0);
    await peer.close();
    await until("original process gone", () => !existsSync("/proc/" + original!.pid));
    expect(peer.events.filter(event => event === "session/request_permission")).toHaveLength(reads ? 0 : 1);
    expect(existsSync(join(original!.cwd, "executions"))).toBeFalse();
    if (reads) expect(reads.count()).toBe(1);
    else expect(readFileSync(file, "utf8")).toBe(w.work + "\n");
    expect(probe.calls()).toBe(1);
    expect(models.ok()).toBeTrue();
  } finally {
    w.online();
    try { await lab.close(); }
    finally { reads?.close(); models?.close(); }
  }
}, 25_000);
