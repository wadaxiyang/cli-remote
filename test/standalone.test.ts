import { expect, test } from "bun:test";
import { connect } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ask } from "../src/daemon";
import { installRuntime } from "../src/distribution/runtime";
import { PROTOCOL, encodeMsg, quote } from "../src/wire";
import { target } from "../src/distribution/files";

const bin = process.env.CLI_REMOTE_TEST_BIN, release = process.env.CLI_REMOTE_TEST_RELEASE;
if (bin && release) test("signed update drains the daemon, rejects corrupt assets, and rolls back", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-release-"));
  const env = { HOME: home, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", CLI_REMOTE_NO_SYSTEMD: "1" };
  const dir = join(home, ".cli-remote");
  const run = (...args: string[]) => Bun.spawnSync([bin, ...args], { cwd: home, env, stdin: "ignore" });
  const info = () => ask<{ pid: number; buildId: string }>({ version: true }, dir);
  const waitFor = async (id: string) => {
    for (let i = 0; i < 100; i++) {
      const status = await info().catch(() => undefined);
      if (status?.buildId === id) return status.pid;
      await Bun.sleep(50);
    }
    throw new Error("daemon did not switch builds");
  };
  try {
    const broken = join(home, "broken");
    mkdirSync(broken);
    copyFileSync(join(release, "release.json"), join(broken, "release.json"));
    writeFileSync(join(broken, "cli-remote-" + target()), "truncated");
    const bad = run("update", "--from", broken);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("SHA-256 mismatch");
    expect(run("daemon", "release").stdout.toString().trim()).toBe("null");
    expect(run("daemon", "install").success).toBeTrue();
    const before = await info();
    const socket = connect(join(dir, "daemon.sock"));
    await once(socket, "connect");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id: "in-flight", out: 0,
      spawn: { cwd: ".", argv: ["/bin/cat"], env: {} } }));
    expect(JSON.parse((await lines.next()).value!).type).toBe("ok");

    const result = run("update", "--from", release);
    expect(result.stdout.toString()).toContain("when idle");
    const next = JSON.parse(JSON.parse(run("daemon", "release").stdout.toString()).payload);
    expect(next.id).not.toBe(before.buildId);
    expect((await info()).buildId).toBe(before.buildId);
    socket.write(encodeMsg({ type: "in", seq: 1, line: "still alive" }));
    expect(JSON.parse((await lines.next()).value!).type).toBe("ack_in");
    expect(JSON.parse((await lines.next()).value!).line).toBe("still alive");
    socket.end(encodeMsg({ type: "close" }));
    expect(await waitFor(next.id)).toBe(before.pid);
    expect(run("update", "--rollback").success).toBeTrue();
    expect(await waitFor(before.buildId)).toBe(before.pid);
    expect(run("daemon", "release").stdout.toString().trim()).toBe("null");
  } finally {
    if (existsSync(join(dir, "daemon.sock"))) run("daemon", "stop");
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

const archive = process.env.CLI_REMOTE_TEST_ARCHIVE;
if (bin && archive) test("worker repairs a damaged executable and rejects a corrupt replacement", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-runtime-"));
  const mock = join(dir, "ssh"), previous = process.env.CLI_REMOTE_SSH;
  try {
    process.env.CLI_REMOTE_SSH = mock;
    const good = `#!/bin/sh\nexec cat ${quote(archive)}\n`;
    writeFileSync(mock, good, { mode: 0o700 });
    const runtime = await installRuntime("fixture", dir);
    const executable = join(runtime, "codex-path/rg");
    const marker = readFileSync(join(runtime, ".verified"), "utf8");
    writeFileSync(executable, "damaged");
    writeFileSync(mock, "#!/bin/sh\nprintf 'incomplete'\n");
    await expect(installRuntime("fixture", dir)).rejects.toThrow("SHA-512");
    expect(readFileSync(executable, "utf8")).toBe("damaged");
    writeFileSync(mock, good);
    expect(await installRuntime("fixture", dir)).toBe(runtime);
    expect(readFileSync(join(runtime, ".verified"), "utf8")).toBe(marker);
    expect(Bun.spawnSync([executable, "--version"]).success).toBeTrue();
  } finally {
    if (previous === undefined) delete process.env.CLI_REMOTE_SSH;
    else process.env.CLI_REMOTE_SSH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
