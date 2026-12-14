import { join } from "node:path";

// Exercise the public daemon commands only in the fixture's disposable HOME.
export function daemonControl(home: string, path: string, command: "install" | "status" | "stop") {
  return Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../../src/main.ts"), "daemon", command], {
    cwd: home, stdin: "ignore",
    env: {
      HOME: home, CODEX_HOME: home, PATH: path, SHELL: "/bin/bash", CLI_REMOTE_NO_SYSTEMD: "1",
      // Simulate installing the service inside an SSH login.
      SSH_CONNECTION: "test", SSH_CLIENT: "test", SSH_TTY: "/dev/pts/test", SSH_AUTH_SOCK: "/test/agent",
    },
  });
}
