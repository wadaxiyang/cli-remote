import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { splitArgs } from "../../src/ssh";
import { quote } from "../../src/wire";

// Opt-in test only. Keep keys, host trust and the forced command inside the
// disposable test directory. No system SSH configuration or user login needed.
export async function loopback(dir: string, home: string, path: string,
  { multiplex = false, denyForward = false, guard = (args: string[]) => args }:
    { multiplex?: boolean; denyForward?: boolean; guard?: (args: string[]) => string[] } = {}) {
  const sshd = Bun.which("sshd");
  if (!sshd) throw new Error("OpenSSH sshd is required for the loopback test");
  // Bun reports "unknown" in a clean environment without USER.
  const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
  const host = join(dir, "host-key"), key = join(dir, "client-key");
  for (const file of [host, key]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file]);
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const known = join(dir, "known_hosts");
  writeFileSync(known, `[127.0.0.1]:${port} ${await Bun.file(host + ".pub").text()}`);
  const command = join(dir, "run");
  writeFileSync(command, `#!/bin/sh
cd ${quote(home)} || exit 1
exec env -i HOME="$PWD" CODEX_HOME="$PWD" SHELL=/bin/bash PATH=${quote(path)} sh -c "$SSH_ORIGINAL_COMMAND"
`, { mode: 0o700 });
  const config = join(dir, "sshd_config"), pid = join(dir, "sshd.pid");
  writeFileSync(config, `Port ${port}
ListenAddress 127.0.0.1
LogLevel ERROR
HostKey "${host}"
PidFile "${pid}"
AuthorizedKeysFile "${key}.pub"
AllowUsers ${user}
AuthenticationMethods publickey
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowTcpForwarding ${denyForward ? "no" : "remote"}
AllowStreamLocalForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand ${quote(command)}
`);
  const server = Bun.spawn(guard([sshd, "-D", "-e", "-f", config]), { stderr: "inherit" });
  let master: Bun.Subprocess | undefined;
  const stopMaster = async () => {
    if (master) { master.kill(); await master.exited; master = undefined; }
  };
  const stop = async () => {
    await stopMaster();
    server.kill();
    await server.exited;
  };
  // Disable background masters by default. For a shared-link test, keep
  // exactly one private foreground master, owned by this fixture.
  const control = multiplex ? join(dir, "control") : "none";
  const ssh = `ssh -F /dev/null -S ${quote(control)} -i ${quote(key)} -p ${port} -o UserKnownHostsFile=${quote(known)} -o StrictHostKeyChecking=yes`;
  try {
    for (let i = 0; i < 100 && server.exitCode == null; i++) {
      if (existsSync(pid)) {
        if (!multiplex || existsSync(control)) return { stop, ssh, stopMaster, command, port };
        master ??= Bun.spawn(guard([...splitArgs(ssh), "-M", "-N", "-o", "ControlPersist=no", "-o", "BatchMode=yes", "127.0.0.1"]),
          { stdio: ["ignore", "ignore", "ignore"] });
        if (master.exitCode !== null) break;
      }
      await Bun.sleep(20);
    }
    throw new Error("temporary OpenSSH fixture did not start");
  } catch (error) {
    await stop();
    throw error;
  }
}
