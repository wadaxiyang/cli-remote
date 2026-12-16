import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { quote } from "../src/wire";

const root = join(import.meta.dir, "..");
function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  const temp = mkdtempSync(join(tmpdir(), "cli-flags-"));
  try {
    return Bun.spawnSync([process.execPath, "--no-env-file", join(root, "src/main.ts"), ...args], {
      env: { HOME: temp, PATH: process.env.PATH, ...env }, stdin: "ignore",
    });
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

test("interactive setup requires a terminal and transport choices are explicit", () => {
  expect(run(["init"]).stderr.toString()).toContain("usage: cli-remote init");
  for (const flags of [["--direct", "--daemon"], ["--daemon", "--direct"]]) {
    expect(run(["codex", ...flags]).stderr.toString()).toContain("mutually exclusive");
  }
  expect(run(["cc", "--direct"]).exitCode).toBe(1);
});

test("both backends use the same CLI and daemon", () => {
  expect(run(["cc", "--version"]).stdout.toString().trim()).toBe(pkg.version);
  const shared = run(["daemon", "version"]).stdout.toString();
  expect(run(["codex", "daemon", "version"]).stdout.toString()).toBe(shared);
  expect(run(["claude", "daemon", "version"]).stdout.toString()).toContain("protocol 2");
  expect(run(["codex", "--version"]).stdout.toString().trim()).toBe(pkg.version);
});

test("Claude ACP helpers require cli-remoted even with a legacy auto setting", () => {
  for (const mode of [undefined, "auto"]) {
    const result = run(["cc", "--host", "test", "--helper", "auth", "status"], {
      CLI_REMOTE_SSH: "/bin/true", CLI_REMOTE_DAEMON: mode,
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("cli-remoted required");
  }
});

test("Claude resolves shared and legacy host settings and forwards --cli verbatim", () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-flags-"));
  try {
    const ssh = join(home, "mock ssh");
    writeFileSync(ssh, `#!/bin/sh
printf '%s\\n' "$2"
exec sh -c "$3"
`, { mode: 0o700 });
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    writeFileSync(join(home, ".local/bin/claude"), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n', { mode: 0o700 });
    const env = { HOME: home, CC_REMOTE_SSH: quote(ssh) };
    const tail = ["--version", "--help", "--host", "ignored", "a b'c", "daemon"];
    function check(host: string, extra = {}, flags: string[] = []) {
      const result = run(["cc", ...flags, "--cli", ...tail], { ...env, ...extra });
      expect(result.exitCode, result.stderr.toString()).toBe(7);
      expect(result.stdout.toString().trim().split("\n")).toEqual([host, ...tail]);
    }
    for (const name of ["cc-remote", "cli-remote"]) {
      mkdirSync(join(home, ".config", name), { recursive: true });
      writeFileSync(join(home, ".config", name, "host"), name + "\n");
      check(name);
    }
    writeFileSync(join(home, ".config/cli-remote/machine.json"), JSON.stringify({ role: "worker", host: "center", lazy: true }));
    expect(run(["status"], env).stdout.toString()).toContain("role: worker");
    check("center");
    check("legacy", { CC_REMOTE_HOST: "legacy" });
    const shared = { CC_REMOTE_HOST: "legacy", CLI_REMOTE_HOST: "shared" };
    check("shared", shared);
    check("flag", shared, ["--host=flag"]);
    const forced = run(["cc", "--daemon", "--cli", "--version"], env);
    expect(forced.exitCode).toBe(1);
    expect(forced.stderr.toString()).toContain("cannot be combined");
    expect(run(["cc", "--host=-bad", "doctor"], env).exitCode).toBe(1);
    expect(run(["codex", "doctor"], { CC_REMOTE_HOST: "legacy", HOME: join(home, "empty") })
      .stderr.toString()).toContain("missing SSH host");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
