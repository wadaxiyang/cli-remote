import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transferLine } from "../src/distribution/progress";
import { receive } from "../src/distribution/files";

const mb = 1048576;

test("terminal bars show totals, rate, ETA and stalls within the available width", () => {
  const line = transferLine(2 * mb, 8 * mb, mb, 0, 1000, false, 80);
  expect(line).toMatch(/^\[=+> +\] 25% 2.0 MiB\/8.0 MiB 1.0 MiB\/s ETA 6s$/);
  expect(transferLine(mb, 4 * mb, 0, 3000, 4000, false, 40)).toMatch(/25% .*waiting 3s$/);
  expect(transferLine(2 * mb, 8 * mb, mb, 0, 1000, false, 30).length).toBeLessThan(30);
  expect(transferLine(mb, mb, mb, 0, 1000, false, 80)).not.toContain("100%");
  expect(transferLine(mb, mb, mb, 0, 1000, true, 80)).toMatch(/^\[=+\] 100% /);
});

test("unknown totals animate without guessing a percentage and Paseo keeps its line protocol", () => {
  const line = (elapsed: number) => transferLine(mb, 0, mb, 0, elapsed, false, 80);
  expect(line(0)).not.toBe(line(150));
  expect(line(150)).not.toMatch(/%|ETA/);
  expect(transferLine(2 * mb, 8 * mb, mb, 0, 1000, false, 0)).toBe("cli-remote: 25% 2.0 MiB/8.0 MiB 1.0 MiB/s ETA 6s");
});

test("SSH size hints are optional, preserve diagnostics and stay out of file bytes and stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-progress-"));
  try {
    const mock = join(dir, "ssh");
    const target = join(dir, "data");
    const file = join(import.meta.dir, "../src/distribution/files.ts");
    const cmd = `import {fromCenter} from ${JSON.stringify(file)};
      await fromCenter("test", ["release", "abc"], ${JSON.stringify(target)}, 2e6)`;
    for (const mode of ["1", "0", "legacy", "failed"]) {
      const size = mode === "1" || mode === "failed" ? "printf 'cli-remote: transfer-size 4\\n' >&2" : "";
      writeFileSync(mock, `#!/bin/sh
echo notice >&2
${size}
printf test
exit ${mode === "failed" ? 1 : 0}
`, { mode: 0o700 });
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", cmd], {
        env: { ...process.env, CLI_REMOTE_PROGRESS: mode === "0" ? "0" : "1", CLI_REMOTE_SSH: mock },
        timeout: 3000,
      });
      expect(result.success).toBe(mode !== "failed");
      expect(result.stdout.length).toBe(0);
      const log = result.stderr.toString();
      expect(log).toContain("notice");
      expect(log).not.toContain("transfer-size");
      expect(log.includes("100%")).toBe(mode === "1");
      expect(log.includes("MiB/s")).toBe(mode === "1" || mode === "legacy");
      expect(readFileSync(target, "utf8")).toBe("test");
      rmSync(target);
    }
    await expect(receive(new Response("abc").body!, target, 20, { total: 10 })).rejects.toThrow("truncated");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
