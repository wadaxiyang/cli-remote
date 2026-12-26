import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ask, waitDaemon } from "../../src/daemon";
import { ownerKey } from "./lab-entry";
import { until } from "./transport";

// Reproduce loss of the source soak process itself, including a daemon that
// was started by an in-flight attach after its first server died.
const setup = `
  import { writeFileSync } from "node:fs";
  import { daemonControl } from "./daemon";
  import { laboratory } from "./reliability";
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1", {}, process.env.LAB_MODE === "auto-started");
  if (process.env.LAB_MODE === "installed") {
    await lab.crash();
    if (!daemonControl(lab.center, process.env.PATH, "install").success) process.exit(1);
  }
  writeFileSync(process.env.HOME + "/ready", lab.dir);
  await Bun.sleep(30000);
`;

if (process.platform === "linux") for (const mode of ["original", "auto-started", "installed"])
test("losing the soak owner retires its " + mode + " daemon", async () => {
  const replacement = mode === "auto-started";
  const home = mkdtempSync(join(tmpdir(), "cr-lease-"));
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH, USER: process.env.USER, SHELL: "/bin/bash",
    CLI_REMOTE_TEST_SSH: process.env.CLI_REMOTE_TEST_SSH, LAB_MODE: mode };
  const owner = Bun.spawn([process.execPath, "--no-env-file", "-e", setup], {
    cwd: import.meta.dir, env, stdio: ["ignore", "ignore", "ignore"],
  });
  let state: string | undefined;
  try {
    await until("fixture", () => existsSync(join(home, "ready")));
    const dir = readFileSync(join(home, "ready"), "utf8");
    expect(dirname(dir)).toBe(home);
    expect(basename(dir)).toStartWith("cr-lab-");
    const center = join(dir, "center");
    state = join(center, ".cli-remote");
    const socket = join(state, "daemon.sock");
    const attach = () => Bun.spawn([join(center, ".local/bin/cli-remoted"), "attach"], {
      cwd: center, env: { HOME: center, PATH: env.PATH, SHELL: env.SHELL }, stdio: ["pipe", "ignore", "ignore"],
    });
    const original = (await ask({ version: true }, state)).pid;
    if (replacement) {
      await ask({ stop: true }, state);
      await until("original stopped", () => !existsSync(socket));
      const door = attach();
      try {
        await waitDaemon(state);
        expect((await ask({ version: true }, state)).pid).not.toBe(original);
      } finally { door.kill(); await door.exited; }
    }
    const exited = (pid: number) => {
      const start = ownerKey(pid);
      return () => {
        try { return ownerKey(pid) !== start; }
        catch { return true; }
      };
    };
    const daemonExited = exited((await ask({ version: true }, state)).pid);
    const sshdExited = env.CLI_REMOTE_TEST_SSH === "1"
      ? exited(Number(readFileSync(join(dir, "sshd.pid"), "utf8"))) : undefined;
    const control = join(dir, "control");
    if (sshdExited && replacement) expect(existsSync(control)).toBeTrue();
    owner.kill("SIGKILL");
    await owner.exited;
    await until("fixture daemon exit", () => daemonExited() && !existsSync(socket), 2000);
    if (sshdExited) {
      await until("fixture ssh exit", () => sshdExited() && !existsSync(control), 2000);
      expect(sshdExited()).toBeTrue();
    }
    const late = attach();
    try {
      await until("late attach rejected", () => late.exitCode !== null, 2000);
      expect(late.exitCode).toBe(125);
      expect(existsSync(socket)).toBeFalse();
    } finally { if (late.exitCode === null && !late.signalCode) late.kill(); await late.exited; }
  } finally {
    if (owner.exitCode === null && !owner.signalCode) owner.kill();
    await owner.exited;
    if (state && existsSync(join(state, "daemon.sock"))) {
      await ask({ stop: true }, state).catch(() => {});
      await until("fixture cleanup", () => !existsSync(join(state!, "daemon.sock")));
    }
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
