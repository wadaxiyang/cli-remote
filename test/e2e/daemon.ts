import { entry } from "./client";

// Exercise the public daemon commands only in the fixture's disposable HOME.
export function daemonControl(home: string, path: string, command: "install" | "status" | "stop") {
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
