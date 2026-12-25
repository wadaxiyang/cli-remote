import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { quote } from "../../src/wire";
import { loopback } from "./loopback";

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

if (process.env.CLI_REMOTE_TEST_SSH === "1") for (const denyForward of [true, false]) {
  test("OpenSSH " + (denyForward ? "denies forwarding before command launch" : "denies the command after forwarding") +
    " and Codex releases the worker endpoint", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cr-denied-"));
    const home = join(dir, "worker"), host = join(dir, "center"), ran = join(host, "denied");
    let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
    try {
      for (const path of [home, host]) mkdirSync(path);
      ssh = await loopback(dir, host, process.env.PATH!, { denyForward });
      // A forced command rejects all shell access without reading or logging
      // the requested command. If -R failed it must never be reached.
      writeFileSync(ssh.command, `#!/bin/sh
: > ${quote(ran)}
exit 126
`);
      const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../src/main.ts"), "codex", "--direct", "doctor"], {
        cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, CODEX_HOME: home,
          CLI_REMOTE_HOST: "127.0.0.1", CLI_REMOTE_SSH: ssh.ssh },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => child.kill(), 5000);
      try {
        const errors = await new Response(child.stderr).text();
        expect(await child.exited).toBe(1);
        expect(errors.includes("ssh/app-server exited (" + (denyForward ? 255 : 126) + ")")).toBeTrue();
        expect(existsSync(ran)).toBe(!denyForward);
        expect((await new Response(child.stdout).text()).length).toBe(0);
        expect(readdirSync(home).filter(name => name.startsWith("cli-remote-exec-"))).toBeEmpty();
      } finally { clearTimeout(timer); }
    } finally {
      await ssh?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 8000);
}
