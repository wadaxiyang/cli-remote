import { workerCodex } from "../src/compatibility";
import { expect, test } from "bun:test";
import { connect } from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { readFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { ask, reserveLauncherChange } from "../src/daemon";
import { codexPackage, installRuntime } from "../src/distribution/runtime";
import { PROTOCOL, encodeMsg, quote } from "../src/wire";
import { digest, target, targets } from "../src/distribution/files";
import { loopback } from "./e2e/loopback";

const bin = process.env.CLI_REMOTE_TEST_BIN, release = process.env.CLI_REMOTE_TEST_RELEASE;
if (bin && release) test("signed update drains the daemon, rejects corrupt assets, and rolls back", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-release-"));
  const env = { HOME: home, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", CLI_REMOTE_NO_SYSTEMD: "1" };
  const dir = join(home, ".cli-remote");
  const entry = join(home, ".local/bin/cli-remote");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  copyFileSync(bin, entry);
  const run = (...args: string[]) => Bun.spawnSync([entry, ...args], { cwd: home, env, stdin: "ignore" });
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
    writeFileSync(join(broken, "cli-remote-" + target() + ".gz"), "truncated");
    const bad = run("update", "--from", broken);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain("SHA-256 mismatch");
    expect(bad.stderr.toString()).not.toContain("Release activated");
    expect(run("daemon", "release").stdout.toString().trim()).toBe("null");
    expect(run("daemon", "install").success).toBeTrue();
    const before = await info();
    const reservation = await reserveLauncherChange(dir);
    expect(reservation).toBeDefined();
    try {
      await expect(reserveLauncherChange(dir)).rejects.toThrow("idle daemon");
      expect((await ask({ versions: "cc" }, dir)).code).toBe("busy");
    } finally { reservation?.destroy(); }
    // The following successful spawn also checks that closing the socket releases the reservation.
    await Bun.sleep(50);
    const socket = connect(join(dir, "daemon.sock"));
    await once(socket, "connect");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id: "in-flight", out: 0,
      spawn: { cwd: ".", argv: ["/bin/cat"], env: {} } }));
    expect(JSON.parse((await lines.next()).value!).type).toBe("ok");

    await expect(reserveLauncherChange(dir)).rejects.toThrow("idle daemon");
    const result = run("update", "--from", release);
    expect(result.stdout.toString()).toContain("when idle");
    expect(result.stderr.toString()).toContain("[=========] Release activated");
    expect(result.stderr.toString()).not.toContain("\x1b");
    const cached = run("update", "--from", release);
    expect(cached.stdout.toString().trim()).toBe("already up to date");
    expect(cached.stderr.toString()).toContain("1/3 Checking the signed release manifest");
    expect(cached.stderr.toString()).toContain("No update needed");
    expect(cached.stderr.toString()).not.toContain("MiB/s");
    const next = JSON.parse(JSON.parse(run("daemon", "release").stdout.toString()).payload);
    expect(Object.keys(next.claudeLauncher).sort()).toEqual(Object.keys(next.files).sort());
    expect(next.id).not.toBe(before.buildId);
    expect(run("--build-id").stdout.toString().trim()).toBe(next.id);
    expect(JSON.parse(run("status", "--json").stdout.toString()).buildId).toBe(next.id);
    expect(JSON.parse(run("cleanup", "--json").stdout.toString()).busy).toBeTrue();
    expect((await info()).buildId).toBe(before.buildId);
    socket.write(encodeMsg({ type: "in", seq: 1, line: "still alive" }));
    expect(JSON.parse((await lines.next()).value!).type).toBe("ack_in");
    expect(JSON.parse((await lines.next()).value!).line).toBe("still alive");
    socket.end(encodeMsg({ type: "close" }));
    expect(await waitFor(next.id)).toBe(before.pid);
    expect(run("update", "--rollback").success).toBeTrue();
    expect(run("--build-id").stdout.toString().trim()).toBe(before.buildId);
    expect(await waitFor(before.buildId)).toBe(before.pid);
    expect(JSON.parse(run("status", "--json").stdout.toString()).buildId).toBe(before.buildId);
    const asset = [...new Bun.Glob("releases/*/" + next.files[target()]).scanSync({ cwd: dir, absolute: true })][0];
    const unused = join(asset, "..", "d".repeat(64));
    writeFileSync(unused, "stale");
    for (const file of [asset, unused]) utimesSync(file, 1, 1);
    expect(run("cleanup", "--apply").success).toBeTrue();
    expect(existsSync(unused)).toBeFalse();
    expect(existsSync(asset)).toBeTrue();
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
  const source = process.env.CLI_REMOTE_DOWNLOAD;
  try {
    process.env.CLI_REMOTE_SSH = mock;
    process.env.CLI_REMOTE_DOWNLOAD = "ssh";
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
    if (source === undefined) delete process.env.CLI_REMOTE_DOWNLOAD;
    else process.env.CLI_REMOTE_DOWNLOAD = source;
    if (previous === undefined) delete process.env.CLI_REMOTE_SSH;
    else process.env.CLI_REMOTE_SSH = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

if (bin && release) test("center verifies Web, restores on restart failure and rolls back offline", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-web-"));
  const env = { HOME: home, PATH: home + ":/usr/bin:/bin" };
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([bin, ...args], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, out, err };
  };
  const live = join(home, ".local/share/cli-remote/history-web");
  const data = join(home, ".cli-remote/history-web");
  const unit = join(home, ".config/systemd/user");
  const source = join(home, "source");
  const web = "cli-remote-history-web.json";
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ready") });
  try {
    for (const path of [join(home, ".config/cli-remote"), data, source, unit]) mkdirSync(path, { recursive: true });
    writeFileSync(join(home, ".config/cli-remote/machine.json"), '{"role":"center"}');
    for (const file of ["release.json", "cli-remote-" + target() + ".gz"]) copyFileSync(join(release, file), join(source, file));
    const update = () => run("update", "--from", source);
    // No service or Web artifact required, even with registration data present.
    writeFileSync(join(data, "access"), "loopback\n");
    expect((await update()).code).toBe(0);
    expect(existsSync(live)).toBeFalse();
    expect((await run("update", "--rollback")).code).toBe(0);
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "package.json"), '{"name":"cli-remote-history-web"}');
    const main = join(live, "main.mjs");
    writeFileSync(main, "original");
    writeFileSync(join(unit, "cli-remote-history-web.service"), "[Service]\n");
    writeFileSync(join(data, "listener.json"), JSON.stringify({ pid: process.pid, port: listener.port }));
    writeFileSync(join(home, "systemctl"), `#!/bin/sh
[ "$1" = --user ] && [ "$5" = ActiveState ] && { cat "$HOME/status"; exit 0; }
[ "$5" = MainPID ] && { echo ${process.pid}; exit 0; }
[ "$2" = restart ] || exit 2
echo restart >> "$HOME/calls"
[ ! -f "$HOME/fail" ] || grep -qx original "$HOME/.local/share/cli-remote/history-web/main.mjs"
`, { mode: 0o700 });
    writeFileSync(join(source, web), "corrupt");
    expect((await update()).err).toContain("History Web SHA-256 mismatch");
    expect((await run("daemon", "release")).out.trim()).toBe("null");
    copyFileSync(join(release, web), join(source, web));
    writeFileSync(join(home, "status"), "active");
    writeFileSync(join(home, "fail"), "");
    expect((await update()).err).toContain("systemctl restart failed");
    expect(readFileSync(main, "utf8")).toBe("original");
    expect((await run("daemon", "release")).out.trim()).toBe("null");
    rmSync(join(home, "fail"));
    const updated = await update();
    expect(updated.code, updated.err).toBe(0);
    expect(updated.out).toContain("History Web updated and restarted");
    expect(readFileSync(main, "utf8")).toBe(readFileSync("history-web/main.mjs", "utf8"));
    rmSync(join(source, web));
    expect((await update()).out).toContain("already up to date");
    writeFileSync(join(home, "status"), "inactive");
    expect((await run("update", "--rollback")).code).toBe(0);
    expect(readFileSync(main, "utf8")).toBe("original");
    expect((await run("update", "--rollback")).code).toBe(0);
    expect(readFileSync(main, "utf8")).not.toBe("original");
    expect(readFileSync(join(home, "calls"), "utf8")).toBe("restart\n".repeat(3));
    expect(readFileSync(join(data, "access"), "utf8")).toBe("loopback\n");
  } finally {
    listener.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

if (bin && release) test("default launchers follow signed selections on both roles, including offline rollback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-entry-"));
  const center = join(dir, "center"), worker = join(dir, "worker");
  const entry = (home: string) => join(home, ".local/bin/cli-remote");
  const path = "/usr/bin:/bin";
  for (const home of [center, worker]) {
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    copyFileSync(bin, entry(home));
  }
  const ssh = await loopback(dir, center, path);
  const run = (home: string, ...args: string[]) => Bun.spawnSync([entry(home), ...args], {
    env: { HOME: home, SHELL: "/bin/bash", PATH: path, CLI_REMOTE_NO_SYSTEMD: "1",
      CLI_REMOTE_SSH: ssh.ssh, CLI_REMOTE_DOWNLOAD: "ssh" }, cwd: home, stdin: "ignore", timeout: 30000,
  });
  const ok = (home: string, ...args: string[]) => {
    const result = run(home, ...args);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const check = async (home: string, id: string, hash: string) => {
    expect(ok(home, "--build-id")).toBe(id);
    expect(JSON.parse(ok(home, "status", "--json")).buildId).toBe(id);
    expect(await digest(entry(home))).toBe(hash);
  };
  const host = "127.0.0.1";
  try {
    const base = ok(center, "--build-id"), hash = await digest(bin);
    const next = JSON.parse(JSON.parse(readFileSync(join(release, "release.json"), "utf8")).payload);
    ok(center, "init", "center");
    ok(worker, "init", "worker", "--host", host, "--lazy");
    ok(center, "update", "--from", release);
    await check(center, next.id, next.files[target()]);
    await check(worker, base, hash);
    ok(worker, "update", "--host", userInfo().username + "@" + host);
    await check(worker, base, hash);
    ok(worker, "update");
    await check(worker, next.id, next.files[target()]);
    for (const [id, expected] of [[base, hash], [next.id, next.files[target()]]]) {
      ok(center, "update", "--rollback");
      await check(center, id, expected);
      ok(worker, "update");
      await check(worker, id, expected);
    }
    const original = [...new Bun.Glob(".cli-remote/releases/*/original").scanSync({ cwd: center, absolute: true })][0];
    writeFileSync(original, "broken");
    expect(run(center, "update", "--rollback").success).toBeFalse();
    await check(center, next.id, next.files[target()]);
  } finally {
    run(center, "daemon", "stop");
    await ssh.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

const packages = process.env.CLI_REMOTE_TEST_PACKAGES;
if (bin && packages && release) test("Linux Lite marks both roles, keeps SSH bindings and updates via the center", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-roles-"));
  const center = join(dir, "center"), worker = join(dir, "worker");
  const cache = join(center, ".cli-remote/packages");
  const config = join(worker, ".config/cli-remote/machine.json");
  const path = "/usr/bin:/bin";
  mkdirSync(cache, { recursive: true });
  mkdirSync(worker);
  const ssh = await loopback(dir, center, path);
  function run(home: string, ...args: string[]) {
    return Bun.spawnSync([bin!, ...args], { cwd: home, env: {
      HOME: home, SHELL: "/bin/bash", PATH: path, CLI_REMOTE_NO_SYSTEMD: "1",
      CLI_REMOTE_SSH: ssh.ssh, CLI_REMOTE_PROGRESS: "1", CLI_REMOTE_RELEASE_SOURCE: "/offline",
      // Public network unavailable. The worker must still bootstrap from SSH.
      HTTPS_PROXY: "http://127.0.0.1:1", https_proxy: "http://127.0.0.1:1",
    }, stdin: "ignore", timeout: 30000 });
  }
  try {
    const init = run(center, "init", "center");
    expect(init.exitCode, init.stderr.toString()).toBe(0);
    expect(init.stdout.toString()).toContain("role: center");
    expect(init.stdout.toString()).not.toContain(".tgz");
    const file = codexPackage(target()).name;
    expect(existsSync(join(cache, file))).toBeFalse();
    copyFileSync(join(packages!, file), join(cache, file));
    expect(run(center, "prefetch", "codex", target()).stdout.toString()).toContain(file);
    expect(existsSync(join(cache, file + ".keep"))).toBeTrue();
    const pid = () => readFileSync(join(center, ".cli-remote/daemon.pid"), "utf8");
    const initial = pid();
    // Repeating setup with a live daemon must not interrupt any session.
    expect(run(center, "init", "center").success).toBeTrue();
    expect(pid()).toBe(initial);

    const host = "127.0.0.1";
    expect(run(center, "update", "--host", host).success).toBeFalse();
    expect(run(worker, "update", "--host", host).success).toBeFalse();
    const lazy = run(worker, "init", "worker", "--host", host, "--lazy");
    expect(lazy.exitCode, lazy.stderr.toString()).toBe(0);
    expect(existsSync(join(worker, ".local/share/cli-remote/runtimes"))).toBeFalse();
    const missing = run(worker, "codex", "--daemon", "doctor");
    expect(missing.success).toBeTrue();
    expect(missing.stdout.toString()).toContain("not installed");
    expect(existsSync(join(worker, ".local/share/cli-remote/runtimes"))).toBeFalse();
    const bound = run(worker, "init", "worker", "--host", host);
    expect(bound.exitCode, bound.stderr.toString()).toBe(0);
    expect(bound.stderr.toString()).toContain("fetching codex-");
    expect(bound.stderr.toString()).toContain("registry.npmjs.org download or verification failed, falling back to SSH");
    expect(bound.stderr.toString()).toMatch(/cli-remote: 100% [\d.]+ MiB\/[\d.]+ MiB/);
    expect(bound.stderr.toString()).not.toContain("transfer-size");
    expect(existsSync(join(cache, file))).toBeTrue();
    rmSync(join(cache, file + ".keep"));
    const transfer = Bun.spawnSync([bin, "daemon", "runtime", "codex", target(), workerCodex], {
      env: { HOME: center, PATH: "/usr/bin:/bin" }, stdout: "ignore",
    });
    expect(transfer.success, transfer.stderr.toString()).toBeTrue();
    expect(existsSync(join(cache, file))).toBeFalse();
    expect(run(worker, "status").stdout.toString()).toContain("center: " + host);
    const local = JSON.parse(run(worker, "status", "--json").stdout.toString());
    expect(local).toMatchObject({ role: "worker", host, version: run(worker, "--version").stdout.toString().trim() });
    const workers = () => JSON.parse(run(center, "workers", "--json").stdout.toString()).workers;
    expect(workers()).toMatchObject([{ id: local.workerId, hostname: local.hostname, active: 0, detached: 0 }]);
    const inspected = run(worker, "status", "--json", "--host", host);
    expect(JSON.parse(inspected.stdout.toString())).toMatchObject({ ...local, centerVersion: local.version, centerDaemon: true });
    expect(run(worker, "status", "--json", "--host", "-invalid").success).toBeFalse();
    expect(run(worker, "prefetch", "codex", target()).exitCode).toBe(1);
    expect(run(worker, "prefetch", "release", target()).exitCode).toBe(1);
    expect(run(worker, "update", "--from", release).exitCode).toBe(1);
    const saved = readFileSync(config, "utf8");
    expect(run(worker, "init", "worker", "--host", "-bad").exitCode).toBe(1);
    expect(readFileSync(config, "utf8")).toBe(saved);
    writeFileSync(join(center, ".local/bin/claude"), '#!/bin/sh\necho "2.1.341 (Claude Code)"\n', { mode: 0o700 });
    const doctor = run(worker, "cc", "doctor");
    expect(doctor.exitCode, doctor.stderr.toString()).toBe(0);
    expect(doctor.stdout.toString()).toContain("host: " + host);

    const updated = run(center, "update", "--from", release);
    expect(updated.exitCode, updated.stderr.toString()).toBe(0);
    expect(updated.stdout.toString()).not.toContain(".tgz");
    expect(run(center, "init", "center").success).toBeTrue();
    const beforeSync = run(worker, "cc", "doctor");
    expect(beforeSync.success).toBeTrue();
    expect(beforeSync.stderr.toString()).not.toContain("fetching");
    expect(JSON.parse(run(worker, "status", "--json").stdout.toString()).buildId).toBe(local.buildId);
    const sync = run(worker, "update");
    for (const dir of ["history-web", "history-web-releases"]) {
      expect(existsSync(join(worker, ".local/share/cli-remote", dir))).toBeFalse();
    }
    expect(sync.exitCode, sync.stderr.toString()).toBe(0);
    expect(sync.stderr.toString()).not.toContain("fetching codex-");
    expect(sync.stderr.toString()).toContain("github.com download or verification failed, falling back to SSH");
    expect(sync.stderr.toString()).toMatch(/cli-remote: 100% [\d.]+ MiB\/[\d.]+ MiB/);
    expect(sync.stderr.toString()).not.toContain("transfer-size");
    expect(sync.stderr.toString().match(/cli-remote: stage \w+/g)).toEqual([
      "cli-remote: stage release", "cli-remote: stage runtime", "cli-remote: stage verify", "cli-remote: stage activate",
    ]);
    const selected = JSON.parse(JSON.parse(readFileSync(join(release, "release.json"), "utf8")).payload);
    const build = () => JSON.parse(run(worker, "status", "--json").stdout.toString()).buildId;
    expect(build()).toBe(selected.id);
    expect(build()).not.toBe(local.buildId);
    const active = join(worker, ".local/share/cli-remote/releases", selected.files[target()]);
    utimesSync(active, 1, 1);
    expect(run(worker, "cleanup", "--apply").success).toBeTrue();
    expect(existsSync(active)).toBeTrue();
    writeFileSync(active, "broken");
    expect(run(worker, "status", "--json").success).toBeFalse();
    expect(run(worker, "update").success).toBeTrue();
    expect(build()).toBe(selected.id);
    // A plugin override must not silently rebind the worker.
    const override = run(worker, "update", "--host", userInfo().username + "@" + host);
    expect(override.exitCode, override.stderr.toString()).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(saved);
    expect(workers()).toHaveLength(1);
    expect(run(worker, "unbind").success).toBeTrue();
    expect(workers()).toHaveLength(0);
    expect(run(worker, "init", "worker", "--host", host).success).toBeTrue();
    expect(workers()[0].id).toBe(local.workerId);
    const rg = join(worker, ".local/share/cli-remote/runtimes/codex", target(), selected.codex, "codex-path/rg");
    writeFileSync(rg, "broken");
    const damaged = run(worker, "codex", "doctor");
    expect(damaged.success).toBeFalse();
    expect(damaged.stderr.toString()).toContain("runtime damaged");
    expect(damaged.stderr.toString()).not.toContain("fetching");
    expect(readFileSync(rg, "utf8")).toBe("broken");
    expect(run(center, "daemon", "uninstall").success).toBeTrue();
    expect(run(center, "status").stdout.toString()).toContain("unconfigured");
    expect(run(worker, "init", "worker", "--host", host, "--lazy").success).toBeFalse();
    expect(readFileSync(config, "utf8")).toBe(saved);
  } finally {
    if (existsSync(join(center, ".cli-remote/daemon.sock"))) run(center, "daemon", "stop");
    await ssh.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

if (bin && release) test("center fetches signed foreign Lite only on demand and never serves corrupt bytes", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-lazy-"));
  const env = { HOME: home, SHELL: "/bin/bash", PATH: "/usr/bin:/bin", HTTPS_PROXY: "http://127.0.0.1:1" };
  const run = (...args: string[]) => Bun.spawnSync([bin, ...args], { cwd: home, env, stdin: "ignore" });
  const foreign = Object.keys(targets).find(p => p !== target())!;
  const source = join(home, "mirror");
  const name = (p: string) => "cli-remote-" + p + ".gz";
  try {
    mkdirSync(source);
    for (const f of ["release.json", name(target())]) copyFileSync(join(release, f), join(source, f));
    expect(run("prefetch", "release", foreign).success).toBeFalse();
    const update = run("update", "--from", "mirror");
    expect(update.exitCode, update.stderr.toString()).toBe(0);
    const manifest = run("daemon", "release").stdout.toString();
    expect(manifest.trim()).toBe(readFileSync(join(release, "release.json"), "utf8").trim());
    const { files } = JSON.parse(JSON.parse(manifest).payload);
    const hash = files[foreign];
    const dir = [...new Bun.Glob(".cli-remote/releases/*/active.json").scanSync({ cwd: home, absolute: true })][0];
    const cache = join(dir, "..", hash);
    expect(existsSync(cache)).toBeFalse();
    expect(run("daemon", "release", "0".repeat(64)).success).toBeFalse();
    const archive = join(source, name(foreign));
    writeFileSync(archive, "broken");
    const bad = run("daemon", "release", hash);
    expect(bad.success).toBeFalse();
    expect(bad.stdout.length).toBe(0);
    expect(bad.stderr.toString()).toContain("SHA-256 mismatch");
    expect(existsSync(cache)).toBeFalse();
    copyFileSync(join(release, name(foreign)), archive);
    const fetch = () => Bun.spawn([bin, "daemon", "release", hash], { cwd: home, env, stdout: "ignore", stderr: "pipe" });
    const first = fetch(), second = fetch();
    expect(await Promise.all([first.exited, second.exited])).toEqual([0, 0]);
    expect(await digest(cache)).toBe(hash);
    writeFileSync(cache, "broken");
    expect(run("prefetch", "release", foreign).success).toBeTrue();
    expect(await digest(cache)).toBe(hash);
    rmSync(archive);
    expect(await fetch().exited).toBe(0);
    expect(run("update", "--rollback").success).toBeTrue();
    expect(run("daemon", "release", hash).success).toBeFalse();
    rmSync(cache);
    expect(run("update", "--rollback").success).toBeTrue();
    expect(existsSync(cache)).toBeFalse();
    copyFileSync(join(release, name(foreign)), archive);
    expect(await fetch().exited).toBe(0);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 30000);

if (bin) test("Lite embeds and verifies the native Linux launcher without network or a compiler", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-launcher-"));
  try {
    mkdirSync(join(home, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(home, ".config/cli-remote/machine.json"), '{"role":"center"}');
    const install = () => Bun.spawnSync([bin, "runtime", "install", "cc"], { cwd: home,
      env: { HOME: home, PATH: "/nonexistent" }, stdin: "ignore" });
    const result = install();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const file = result.stdout.toString().trim().split(" ").at(-1)!;
    expect(file).toBe(join(home, ".cli-remote/launchers", await digest(file), "claude"));
    if (release) {
      const manifest = JSON.parse(JSON.parse(readFileSync(join(release, "release.json"), "utf8")).payload);
      expect(await digest(file)).toBe(manifest.claudeLauncher[target()]);
    }
    expect(readFileSync(file).readUInt16LE(18)).toBe(process.arch === "arm64" ? 183 : 62);
    writeFileSync(file, "damaged");
    expect(install().success).toBeTrue();
    expect(file).toContain(await digest(file));
    expect(existsSync(join(home, ".config/cli-remote/claude-runtime.json"))).toBeFalse();
  } finally { rmSync(home, { recursive: true, force: true }); }
});
