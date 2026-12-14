import { existsSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { quote } from "../../src/wire";

// Opt-in test only. Keep keys, host trust and the forced command inside the
// disposable test directory. No system SSH configuration or user login needed.
export async function loopback(dir: string, home: string, path: string) {
  const sshd = Bun.which("sshd");
  if (!sshd) throw new Error("OpenSSH sshd is required for the loopback test");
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
HostKey "${host}"
PidFile "${pid}"
AuthorizedKeysFile "${key}.pub"
AllowUsers ${userInfo().username}
AuthenticationMethods publickey
StrictModes no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowTcpForwarding remote
AllowStreamLocalForwarding no
AllowAgentForwarding no
PermitTTY no
ForceCommand ${quote(command)}
`);
  const server = Bun.spawn([sshd, "-D", "-e", "-f", config], { stderr: "inherit" });
  const stop = async () => { server.kill(); await server.exited; };
  for (let i = 0; i < 100 && server.exitCode == null; i++) {
    if (existsSync(pid)) return {
      stop,
      ssh: `ssh -F /dev/null -i ${quote(key)} -p ${port} -o UserKnownHostsFile=${quote(known)} -o StrictHostKeyChecking=yes`,
    };
    await Bun.sleep(20);
  }
  await stop();
  throw new Error("temporary sshd did not start");
}
