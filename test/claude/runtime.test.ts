import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedRuntime, pinIsolation, prepareIsolated, scopeId, verifyRuntime } from "../../src/claude/runtime";
import { lockedLaunch, sessionArgs } from "../../src/claude/writer";
import { atomicWrite } from "../../src/distribution/files";
import { agentTarget } from "../../src/managed/paths";
import { linuxFixture } from "./linux-fixture";

const dirs: string[] = [];
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "cc-runtime-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function installation() {
  const center = temporary(), directory = join(center, "dedicated");
  const fixture = linuxFixture(center, directory, "2.1.348");
  writeFileSync(fixture.bin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.348 (Claude Code)"; exit 0; fi
printf '{"configDirectory":"%s"}\\n' "$CLAUDE_CONFIG_DIR"
exit 1
`, { mode: 0o700 });
  return { ...fixture, center, directory, config: join(center, ".config/cli-remote/claude-runtime.json") };
}

test("Linux runtime validates the effective directory even while logged out and never falls back", async () => {
  const { center, bin, config, launcher } = installation();
  const runtime = isolatedRuntime(center)!;
  await verifyRuntime(runtime);
  expect(runtime.env.SSH_AUTH_SOCK).toBeUndefined();
  expect(runtime.env.ANTHROPIC_API_KEY).toBeUndefined();
  writeFileSync(bin, readFileSync(bin, "utf8").replace("$CLAUDE_CONFIG_DIR", "/wrong"));
  await expect(verifyRuntime(runtime)).rejects.toThrow(/auth-directory-mismatch/);
  expect(isolatedRuntime(center)!.revision).not.toBe(runtime.revision);
  rmSync(launcher);
  expect(() => isolatedRuntime(center)).toThrow(/unavailable/);
  writeFileSync(config, JSON.stringify({ provider: "external", adapter: "cac" }));
  expect(() => isolatedRuntime(center)).toThrow(/Legacy/);
  pinIsolation(center);
  rmSync(config);
  expect(() => isolatedRuntime(center)).toThrow(/unavailable/);
});

test("system and managed selection keep one environment and reject a broken selection", async () => {
  const { center, bin, launcher } = installation();
  const target = () => agentTarget("cc", { SSH_AUTH_SOCK: "private", CLAUDE_CONFIG_DIR: "/other" }, center);
  const system = target();
  expect(system.binary).toBe(launcher);
  expect(system.env.CLI_REMOTE_CC_PROGRAM).toBe(bin);
  expect(system.env.DISABLE_AUTOUPDATER).toBe("1");
  expect(system.env.SSH_AUTH_SOCK).toBeUndefined();
  const root = join(center, ".cli-remote/agents/cc");
  const version = "2.1.351";
  const managed = join(root, version, "bin/claude");
  mkdirSync(join(root, version, "bin"), { recursive: true });
  symlinkSync(version, join(root, "current"));
  expect(target).toThrow(/unavailable/);
  writeFileSync(managed, readFileSync(bin, "utf8"), { mode: 0o700 });
  await expect(verifyRuntime(target().runtime!)).rejects.toThrow(/mismatch/);
  // The parallel auth probe can still be executing the old file after the version mismatch.
  atomicWrite(managed, readFileSync(bin, "utf8").replace("2.1.348", version), 0o700);
  const selected = target();
  expect(selected.env.CLI_REMOTE_CC_PROGRAM).toBe(managed);
  expect(selected.runtime!.id).toBe(system.runtime!.id);
  expect(selected.runtime!.revision).not.toBe(system.runtime!.revision);
  await verifyRuntime(selected.runtime!);
  rmSync(join(root, "current"));
  expect(target().runtime!.revision).toBe(system.runtime!.revision);
});

test("a failed namespace check cannot start the vendor CLI or expose private state", async () => {
  const { center, launcher, directory } = installation();
  writeFileSync(launcher, "#!/bin/sh\nexit 126\n");
  await expect(verifyRuntime(isolatedRuntime(center)!)).rejects.toThrow(/namespace/);
  chmodSync(directory, 0o755);
  expect(() => isolatedRuntime(center)).toThrow(/unavailable/);
  chmodSync(directory, 0o700);
  const path = join(directory, ".claude/projects");
  rmSync(path, { recursive: true });
  symlinkSync(temporary(), path);
  expect(() => isolatedRuntime(center)).toThrow(/unavailable/);
});

test("only the original worker, project, center and runtime can reopen an owned native transcript", () => {
  const { center, config } = installation();
  const runtime = isolatedRuntime(center)!;
  const worker = crypto.randomUUID(), id = crypto.randomUUID(), node = crypto.randomUUID();
  const binding = { runtime: runtime.id, worker, project: "/project" };
  const start = () => prepareIsolated(runtime, binding, ["--session-id", id], center, node);
  const scope = start().CLAUDE_CODE_PROJECT_DIR_NAME;
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  expect(start).toThrow(/already reserved/);
  const resume = () => prepareIsolated(runtime, binding, ["--resume", id], center, node);
  expect(resume).toThrow(/missing native/);
  const seed = (name: string) => {
    const folder = join(runtime.env.CLAUDE_CONFIG_DIR!, "projects", name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, id + ".jsonl"), "{}\n");
  };
  seed(scope!);
  expect(resume().CLAUDE_CODE_PROJECT_DIR_NAME).toBe(scope);
  const next = { ...JSON.parse(readFileSync(config, "utf8")), generation: crypto.randomUUID() };
  writeFileSync(config, JSON.stringify(next));
  const rotated = isolatedRuntime(center)!;
  expect(rotated.id).not.toBe(runtime.id);
  for (const [target, b, c] of [
    [runtime, { ...binding, worker: crypto.randomUUID() }, node],
    [runtime, { ...binding, project: "/different" }, node],
    [runtime, binding, crypto.randomUUID()],
    [rotated, { ...binding, runtime: rotated.id }, node],
  ] as const) {
    seed(scopeId(b, c)); // Even copying a transcript cannot grant ownership.
    expect(() => prepareIsolated(target, b, ["--resume", id], center, c)).toThrow(/unknown Claude session/);
  }
});

test("Claude cannot start when the daemon has already been replaced", () => {
  const dir = temporary();
  writeFileSync(join(dir, "claude"), "#!/bin/sh\ntouch started\n", { mode: 0o700 });
  const child = (parent: number, command: string) => Bun.spawnSync([
    process.execPath, "--no-env-file", join(import.meta.dir, "../../src/main.ts"), "--cc-daemon-child",
    String(parent), dir, command, "--session-id", crypto.randomUUID(),
  ], { cwd: dir, env: { PATH: dir + ":/usr/bin:/bin", HOME: dir } });
  expect(child(process.pid + 1, "claude").exitCode).toBe(125);
  expect(child(process.pid, join(dir, "claude")).exitCode).toBe(125);
  expect(existsSync(join(dir, "started"))).toBeFalse();
  expect(existsSync(join(dir, ".cli-remote"))).toBeFalse();
  expect(child(process.pid, "claude").exitCode).toBe(0);
  expect(existsSync(join(dir, "started"))).toBeTrue();
});

test("Claude lock spans exec, skips disposable probes and releases on process death", async () => {
  const dir = temporary(), id = crypto.randomUUID();
  expect(sessionArgs(["--resume=" + id.toUpperCase()]).writer).toBe(id);
  expect(sessionArgs(["--resume", id, "--no-session-persistence"]).writer).toBeUndefined();
  for (const args of [["-c"], ["--resume"], ["--resume", "../x"], ["-r", id, "--resume", id]]) {
    expect(() => sessionArgs(args)).toThrow();
  }
  const command = (key: string, script: string) => {
    const launch = lockedLaunch(dir, key, "/bin/sh", ["-c", script]);
    return [launch.command, ...launch.args];
  };
  const active = Bun.spawn(command(id, "echo ready; exec sleep 10"), { stdout: "pipe" });
  try {
    const reader = active.stdout.getReader();
    expect((await reader.read()).done).toBeFalse();
    expect(Bun.spawnSync(command(crypto.randomUUID(), "exit 0")).exitCode).toBe(0);
    expect(Bun.spawnSync(command(id, "exit 0")).exitCode).toBe(75);
  } finally { active.kill("SIGKILL"); await active.exited; }
  expect(Bun.spawnSync(command(id, "exit 0")).exitCode).toBe(0);
});
