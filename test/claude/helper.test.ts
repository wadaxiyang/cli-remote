import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { client } from "../e2e/client";
import { laboratory } from "../e2e/reliability";
import { until } from "../e2e/transport";

for (const protocolVersion of [1, 2]) for (const daemon of ["off", "on"]) {
  const stage = daemon === "on" ? "daemon probe" : "direct SSH";
  test(`Claude ACP v${protocolVersion} reaps the auth helper during ${stage}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "cr-status-"));
    const ssh = join(root, "ssh"), ready = join(root, "ready");
    const probe = join(root, "mock.ts");
    writeFileSync(ssh, "#!/bin/sh\nexec " + quote(process.execPath) + " --no-env-file " + quote(probe) + "\n", { mode: 0o700 });
    writeFileSync(probe, `
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.HOME + "/ready", process.ppid + " " + process.pid);
      await Bun.sleep(1200);
      console.log(JSON.stringify({ loggedIn: false }));
    `);
    const peer = client("cc", root, { HOME: root, PATH: process.env.PATH, SHELL: "/bin/bash",
      CLI_REMOTE_HOST: "test", CLI_REMOTE_DAEMON: daemon, CLI_REMOTE_SSH: ssh }, false, ["--serve"]);
    let pids: number[] = [];
    try {
      try {
        const init = await peer.call("initialize", protocolVersion === 1 ? { protocolVersion, clientCapabilities: {} }
          : { protocolVersion, capabilities: {}, info: { name: "fixture", version: "1" } });
        expect(init.protocolVersion).toBe(protocolVersion);
        await until("auth probe", () => existsSync(ready) && readFileSync(ready, "utf8").includes(" "));
        pids = readFileSync(ready, "utf8").split(" ").map(Number);
        expect(pids.every(pid => pid > 1)).toBeTrue();
      } finally { await peer.close(); }
      const gone = () => pids.every(pid => !existsSync("/proc/" + pid));
      const reaped = gone();
      if (!reaped) await until("fixture helper exit", gone);
      expect(reaped).toBeTrue();
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 10000);
}

test("an auth helper failure does not echo its stderr into ACP diagnostics", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-status-"));
  const ssh = join(root, "ssh");
  writeFileSync(ssh, "#!/bin/sh\necho fixture-private-diagnostic >&2\nexit 1\n", { mode: 0o700 });
  const peer = client("cc", root, { HOME: root, PATH: process.env.PATH, SHELL: "/bin/bash",
    CLI_REMOTE_HOST: "test", CLI_REMOTE_DAEMON: "off", CLI_REMOTE_SSH: ssh }, false, ["--serve"]);
  try {
    try {
      await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await until("status failure", () => peer.hasDiagnostic("claude auth status failed"));
    } finally { await peer.close(); }
    expect(peer.hasDiagnostic("fixture-private-diagnostic")).toBeFalse();
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 10000);

test("closing Claude ACP releases a running daemon status check", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const w = lab.worker(0);
  try {
    const ready = join(lab.center, "ready");
    writeFileSync(join(lab.center, ".local/bin/claude"), `#!/bin/sh
[ "$1 $2" = "auth status" ] || exit 1
echo "$$" > "$HOME/ready"
exec sleep 4
`, { mode: 0o700 });
    const peer = client("cc", w.work, w.env, false, ["--serve"]);
    let pid: number;
    try {
      await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      await until("running status check", () => existsSync(ready) && !!readFileSync(ready, "utf8").trim());
      pid = Number(readFileSync(ready, "utf8"));
      expect((await lab.status()).instances[0]?.pid).toBe(pid);
    } finally { await peer.close(); }
    await until("remote status exit", async () => {
      const state = await lab.status();
      return !state.instances.length && !state.closing;
    }, 1200);
    expect(existsSync("/proc/" + pid)).toBeFalse();
    expect(existsSync("/proc/" + readFileSync(join(w.home, "attach.pid"), "utf8"))).toBeFalse();
  } finally { await lab.close(); }
}, 10000);
