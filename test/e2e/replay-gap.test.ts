import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { laboratory } from "./reliability";
import { until } from "./transport";

for (const backend of ["grok", "dsh"] as const) {
  for (const fault of ["trim", "gap"]) {
    test(backend + " stops after a worker side effect when daemon replay has a " + fault, async () => {
      const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1", fault === "trim" ? { CLI_REMOTE_SPOOL_BYTES: "1" } : {});
      const worker = lab.worker(0);
      const hold = join(lab.center, "hold-reply"), log = join(worker.work, "executions");
      try {
        const peer = await worker.open(backend);
        const { sessionId } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
        writeFileSync(hold, "");
        writeFileSync(join(worker.work, "marker"), "completed");
        const interrupted = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "probe" }] })
          .then(() => false, () => true);
        await until("center has the tool result", () => existsSync(hold + ".ready"));
        expect(readFileSync(log, "utf8")).toBe(worker.work + "\n");
        await worker.cut(true);
        await until("detached", async () => (await lab.status()).instances[0]?.state === "detached");
        const original = (await lab.status()).instances[0]!;
        rmSync(hold);
        await until("offline reply", async () => (await lab.status()).instances[0]!.outSeq > original.outSeq);
        if (fault === "trim") {
          expect((await lab.status()).instances[0]!.baseSeq).toBeGreaterThan(original.outSeq);
        } else {
          // Only the private fixture's database, never a running user daemon.
          const db = new Database(join(lab.state, "daemon.db"), { readwrite: true });
          try {
            expect(db.query("DELETE FROM lines WHERE id=? AND seq=?").run(original.id, original.outSeq + 1).changes).toBe(1);
          } finally { db.close(); }
        }
        worker.online();
        expect(await interrupted).toBeTrue();
        await expect(peer.close()).rejects.toThrow("bad exit: code=1 signal=null timeout=none");
        expect(peer.hasDiagnostic(fault === "trim" ? "output sequence out of range or trimmed" : "daemon replay failed or incomplete")).toBeTrue();
        expect(peer.messages).toEqual([]);
        expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
        expect((await lab.status()).instances).toMatchObject([{ id: original.id, pid: original.pid }]);
        expect(readFileSync(log, "utf8")).toBe(worker.work + "\n");
        expect(existsSync(join(original.cwd, "executions"))).toBeFalse();
        expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
      } finally {
        rmSync(hold, { force: true });
        worker.online();
        await lab.close();
      }
    }, 20000);
  }
}
