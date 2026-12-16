import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";
import { PROTOCOL } from "../src/wire";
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

test("direct worker update shows stages even without downloads and honors quiet mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-update-"));
  try {
    const config = join(dir, ".config/cli-remote");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "machine.json"), JSON.stringify({ role: "worker", host: "fixture", lazy: true }));
    const mock = join(dir, "ssh");
    const identity = { role: "center", protocol: PROTOCOL, version, centerId: crypto.randomUUID() };
    writeFileSync(mock, `#!/bin/sh\necho '${JSON.stringify(identity)}'\n`, { mode: 0o700 });
    const run = (extra = {}) => Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "update"], {
      env: { HOME: dir, PATH: "/usr/bin:/bin", CLI_REMOTE_SSH: mock, ...extra }, timeout: 5000,
    });
    const normal = run();
    expect(normal.exitCode, normal.stderr.toString()).toBe(0);
    expect(normal.stdout.toString().trim()).toBe(`synced ${version} from fixture`);
    const log = normal.stderr.toString();
    expect(log).toMatch(/1\/3 Checking the center release.*2\/3 Verifying.*3\/3 Activating.*\[=+\] Sync complete/s);
    expect(log).not.toMatch(/MiB|100%|\x1b|\r/);
    const quiet = run({ CLI_REMOTE_PROGRESS: "0" });
    expect(quiet.success).toBeTrue();
    expect(quiet.stderr.length).toBe(0);
    const plugin = run({ CLI_REMOTE_PROGRESS: "1" });
    expect(plugin.stderr.toString().trim()).toBe("cli-remote: stage release\ncli-remote: stage verify\ncli-remote: stage activate");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("piped update prints a bar without escapes and leaves other piped transfers quiet", () => {
  const file = join(import.meta.dir, "../src/distribution/progress.ts");
  for (const update of [false, true]) {
    const code = `import {updateStages, withProgress} from ${JSON.stringify(file)};
      if (${update}) updateStages();
      await withProgress(true, async meter => {
        if (meter) { meter.total = 1048576; meter.advance(1048576); }
      });`;
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", code], { env: { PATH: "/usr/bin:/bin" } });
    expect(result.success).toBeTrue();
    expect(result.stdout.length).toBe(0);
    if (update) expect(result.stderr.toString()).toMatch(/^\[=+\] 100% 1.0 MiB\/1.0 MiB [\d.]+ MiB\/s\n$/);
    else expect(result.stderr.length).toBe(0);
  }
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
