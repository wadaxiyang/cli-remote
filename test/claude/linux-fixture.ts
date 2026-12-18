import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Simulates the launcher contract only. Testing namespaces requires the
// compiled launcher and an authorized user namespace.
export function linuxFixture(center: string, directory: string, version: string) {
  const bin = join(center, ".local/bin/claude"), launcher = join(directory, "launcher");
  const config = join(center, ".config/cli-remote/claude-runtime.json");
  mkdirSync(join(center, ".local/bin"), { recursive: true });
  mkdirSync(join(center, ".config/cli-remote"), { recursive: true });
  for (const name of ["projects", "sessions", "backups"]) {
    mkdirSync(join(directory, ".claude", name), { recursive: true, mode: 0o700 });
  }
  writeFileSync(config, JSON.stringify({
    provider: "linux", home: directory, launcher, systemVersion: version,
  }), { mode: 0o600 });
  writeFileSync(launcher, `#!/bin/sh
set -eu
test "$DISABLE_AUTOUPDATER" = 1
test "$CLAUDE_CONFIG_DIR" = "$HOME/.claude"
test -n "$CLI_REMOTE_CC_ID"
if [ "$1" = --cli-remote-check ]; then
  echo cli-remote-linux-v2
elif [ "$1" = auth ] && [ "$2" = status ]; then
  "$CLI_REMOTE_CC_PROGRAM" "$@" | sed "s|$CLAUDE_CONFIG_DIR|/home/claude/.claude|g"
else
  exec "$CLI_REMOTE_CC_PROGRAM" "$@"
fi
`, { mode: 0o700 });
  return { bin, launcher, config, env: directory };
}
