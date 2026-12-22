import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkedLauncher, installUserLauncher } from "../../src/claude/launcher";
import { directoryId, linuxConfig, resolveConfig } from "../../src/claude/runtime";
import { launcherStatus, switchLauncher } from "../../src/distribution/claude-launcher";
import { digest } from "../../src/distribution/files";
import { linuxFixture } from "./linux-fixture";

// Exercise selection and recovery with two different local ELF files. Only
// the namespace probe is simulated here. No installation outside this HOME.
test("managed isolation switches both ways, preserves the account and rolls back a failed publish", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-launcher-")), root = join(dir, ".cli-remote");
  try {
    const { config, bin, env } = linuxFixture(dir, join(dir, "private"), "2.1.354");
    writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const image = async (path: string) => checkedLauncher(readFileSync(path), await digest(path));
    const old = await image("/usr/bin/true"), next = await image("/usr/bin/false");
    expect(() => checkedLauncher(old.bytes, next.sha256)).toThrow("Invalid embedded");
    const custom = linuxConfig(dir)!;
    expect(await launcherStatus(custom, next.sha256, dir)).toBe("custom");
    const before = { ...custom, launcher: await installUserLauncher(root, old), identity: {
      id: "a".repeat(64), directory: directoryId(custom),
    } };
    writeFileSync(join(env, ".runtime-id"), before.identity.id + "\n", { mode: 0o600 });
    writeFileSync(config, JSON.stringify(before));
    const original = readFileSync(config);
    const noop = async () => {};
    const fail = async () => { throw Error("failed"); };
    expect(await launcherStatus(before, next.sha256, dir)).toBe("outdated");
    await expect(switchLauncher(dir, before, next, noop, false, fail)).rejects.toThrow("failed");
    expect(readFileSync(config)).toEqual(original);
    await expect(switchLauncher(dir, before, next, fail, false, noop)).rejects.toThrow("failed");
    expect(readFileSync(config)).toEqual(original);
    await switchLauncher(dir, before, next, noop, false, noop);
    const active = linuxConfig(dir)!;
    expect(await launcherStatus(active, next.sha256, dir)).toBe("current");
    expect(resolveConfig(dir, active).id).toBe(before.identity.id);
    expect(active).toEqual({ ...before, launcher: join(root, "launchers", next.sha256, "claude") });
    writeFileSync(active.launcher, "broken");
    expect(await launcherStatus(active, next.sha256, dir)).toBe("outdated");
    await expect(switchLauncher(dir, active, next, fail, false, noop)).rejects.toThrow("failed");
    expect(readFileSync(active.launcher, "utf8")).toBe("broken");
    rmSync(active.launcher);
    expect(await launcherStatus(active, next.sha256, dir)).toBe("missing");
    await switchLauncher(dir, active, next, noop, false, noop);
    expect(await digest(active.launcher)).toBe(next.sha256);
    await switchLauncher(dir, active, old, noop, false, noop);
    expect(linuxConfig(dir)).toEqual(before);
    chmodSync(before.launcher, 0o777);
    expect(await launcherStatus(before, old.sha256, dir)).toBe("unsafe");
    rmSync(before.launcher);
    symlinkSync(active.launcher, before.launcher);
    expect(await launcherStatus(before, old.sha256, dir)).toBe("unsafe");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
