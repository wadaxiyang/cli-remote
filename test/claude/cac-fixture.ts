import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A disposable installation only. The real wrapper can also be exercised
// against the loopback Messages fixture without accessing vendor credentials.
export function cacFixture(center: string, directory: string, version: string) {
  const root = join(directory, ".cac"), env = join(root, "envs/work");
  const bin = join(root, "versions", version, "claude");
  mkdirSync(join(root, "versions", version), { recursive: true });
  mkdirSync(join(center, ".config/cli-remote"), { recursive: true });
  writeFileSync(join(center, ".config/cli-remote/claude-runtime.json"), JSON.stringify({
    provider: "external", adapter: "cac", home: directory, environment: "work",
    cacVersion: "1.5.7", claudeVersion: version,
  }), { mode: 0o600 });
  return { bin, root, env, initialize() {
    if (process.env.CLI_REMOTE_TEST_CAC) {
      const proc = Bun.spawnSync([process.env.CLI_REMOTE_TEST_CAC, "env", "create", "work", "-c", version], {
        cwd: directory, env: { HOME: directory, SHELL: "/bin/bash", PATH: "/usr/bin:/bin" }, timeout: 15_000,
      });
      if (!proc.success) throw new Error("could not prepare disposable cac environment");
      return;
    }
    mkdirSync(join(env, ".claude"), { recursive: true });
    mkdirSync(join(root, "bin"), { recursive: true });
    writeFileSync(join(root, "current"), "work");
    writeFileSync(join(env, "version"), version);
    writeFileSync(join(env, "uuid"), crypto.randomUUID());
    writeFileSync(join(env, ".claude/settings.json"), "{}");
    for (const name of ["cac-dns-guard.js", "fingerprint-hook.js"]) writeFileSync(join(root, name), "");
    writeFileSync(join(root, "bin/claude"), `#!/bin/sh
set -eu
# CAC_WRAPPER_VER=1.5.7
test "$CLAUDE_CONFIG_DIR" = "$HOME/.cac/envs/work/.claude"
exec "$HOME/.cac/versions/${version}/claude" "$@"
`, { mode: 0o700 });
  } };
}
