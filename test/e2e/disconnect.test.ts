import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

for (const forwarded of [false, true]) {
  test(forwarded ? "SSH loss after forwarding stops the executor" : "forwarding failure aborts doctor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-remote-drop-"));
    const fake = join(dir, "disconnect");
    writeFileSync(fake, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in
    127.0.0.1:0:127.0.0.1:*) port=\${arg##*:}; if [ "${forwarded}" = true ]; then echo "Allocated port $port for remote forward to 127.0.0.1:$port" >&2; fi ;;
  esac
done
${forwarded ? `read -r request || exit 42
echo received-initialize >&2` : ""}
exit 255
`, { mode: 0o700 });
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../src/main.ts"), "codex", "--direct", "doctor"], {
      cwd: dir, env: {
        PATH: process.env.PATH, HOME: dir, TMPDIR: dir, CODEX_HOME: dir,
        CLI_REMOTE_HOST: "test", CLI_REMOTE_SSH: fake,
      }, stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      const errors = await new Response(child.stderr).text();
      expect(await child.exited).toBe(1);
      expect(errors).toContain("ssh/app-server exited (255)");
      expect(errors.includes("received-initialize")).toBe(forwarded);
      expect(await new Response(child.stdout).text()).toBe("");
      expect(readdirSync(dir).filter(name => name.startsWith("cli-remote-exec-"))).toBeEmpty();
    } finally {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 8000);
}
