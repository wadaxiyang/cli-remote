import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../../src/compatibility";

export function installWorkerAgent(center: string, backend: "grok" | "dsh") {
  mkdirSync(join(center, ".local/bin"), { recursive: true });
  writeFileSync(join(center, ".local/bin", backend), `#!/bin/sh
if [ "${backend}" = dsh ]; then
  if [ "$1" = --version ]; then echo "${cli.dsh.tested}"; exit 0; fi
  [ "$1 $2 $3" = "--profile acp --patch" ] || exit 1
  if [ "$5" = --dump-config ]; then
    sed -e '/^- insert:/d' -e 's/^    - id:/- id:/' -e 's/^      name:/  name:/' "$4"
    if [ -e "$HOME/bad-profile" ]; then echo "- id: tool-new"; fi
    exit 0
  fi
else
  [ "$*" = "agent --no-leader stdio" ] || exit 1
fi
exec "${process.execPath}" --no-env-file "${import.meta.dir}/worker-acp-agent.ts" "${backend}"
`, { mode: 0o700 });
}
