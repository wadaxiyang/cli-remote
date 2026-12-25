import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCounter } from "./e2e/read-counter";

test("read-only worker probe distinguishes marker setup from repeated commands", () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-read-count-"));
  const marker = join(dir, "marker");
  const reads = readCounter(marker);
  try {
    expect(reads.count()).toBe(0);
    for (let i = 1; i <= 3; i++) {
      writeFileSync(marker, "probe");
      expect(reads.count()).toBe(i - 1);
      expect(Bun.spawnSync(["/bin/cat", marker]).stdout.toString()).toBe("probe");
    }
    expect(reads.count()).toBe(3);
    const repeated = Bun.spawnSync(["/bin/cat", marker, marker]);
    expect(repeated.stdout.toString()).toBe("probeprobe");
    expect(reads.count()).toBe(5);
    closeSync(openSync(marker, "r"));
    expect(() => reads.count()).toThrow("empty read observation");
  } finally {
    reads.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
