import { mkdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ask } from "../../src/daemon";
import { entry } from "./client";

// Exercise the public daemon commands only in the fixture's disposable HOME.
export function daemonControl(home: string, path: string, command: "install" | "status" | "stop") {
  if (command === "install") {
    mkdirSync(join(home, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(home, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
  }
  const options = {
    cwd: home, stdin: "ignore",
    env: {
      HOME: home, CODEX_HOME: home, PATH: path, SHELL: "/bin/bash", CLI_REMOTE_NO_SYSTEMD: "1",
      // Simulate installing the service inside an SSH login.
      SSH_CONNECTION: "test", SSH_CLIENT: "test", SSH_TTY: "/dev/pts/test", SSH_AUTH_SOCK: "/test/agent",
    },
  } as const;
  const result = Bun.spawnSync([...entry, "daemon", command], options);
  if (command === "install" && result.success && process.env.CLI_REMOTE_TEST_RELEASE) {
    return Bun.spawnSync([...entry, "update", "--from", process.env.CLI_REMOTE_TEST_RELEASE], options);
  }
  return result;
}

// Require a real exec of the wrapper, without closing the ACP client first.
export async function requestReload(home: string) {
  const dir = join(home, ".cli-remote"), file = join(dir, "daemon.pid");
  const modified = statSync(file).mtimeMs;
  const { pid } = await ask({ version: true }, dir);
  const reply = await ask({ reload: true }, dir);
  if (!reply.pending) throw new Error("expected a live daemon instance");
  return async () => {
    for (let i = 0; i < 100; i++) {
      const status = await ask({ status: true }, dir).catch(() => undefined);
      if (status && !status.reloadPending && status.pid === pid && !status.instances.length &&
          statSync(file).mtimeMs > modified) return;
      await Bun.sleep(80);
    }
    throw new Error("idle client blocked daemon reload");
  };
}
