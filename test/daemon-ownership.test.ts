import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, waitDaemon } from "../src/daemon";
import { until } from "./e2e/transport";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cr-daemon-owner-"));
  const dir = join(home, ".cli-remote"), socket = join(dir, "daemon.sock");
  mkdirSync(dir);
  const children: Bun.Subprocess[] = [];
  const start = (args = [join(import.meta.dir, "../src/main.ts"), "daemon", "serve"]) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
      cwd: home, env: { HOME: home, TMPDIR: home, CLI_REMOTE_NO_SYSTEMD: "1", PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    children.push(child);
    return child;
  };
  const running = (c: Bun.Subprocess) => c.exitCode === null && !c.signalCode;
  const close = async () => {
    for (const child of children) if (running(child)) child.kill();
    await Promise.all(children.map(child => child.exited));
    rmSync(home, { force: true, recursive: true });
  };
  return { dir, socket, start, close, running };
}

test("a stalled daemon still owns its socket and replay database", async () => {
  const lab = fixture();
  const primary = lab.start();
  try {
    await waitDaemon(lab.dir);
    expect((await ask({ version: true }, lab.dir)).pid).toBe(primary.pid);
    const inode = lstatSync(lab.socket).ino;
    const db = new Database(join(lab.dir, "daemon.db"));
    try {
      db.run("INSERT INTO lines (id, seq, line, bytes) VALUES ('probe', 1, 'a', 2)");
      primary.kill("SIGSTOP");
      try {
        await until("paused test daemon", () => readFileSync("/proc/" + primary.pid + "/status", "utf8").includes("State:\tT"));
        const contender = lab.start();
        const result = await Promise.race([contender.exited, Bun.sleep(2000).then(() => "running")]);
        const replay = db.query("SELECT COUNT(*) AS rows FROM lines WHERE id = 'probe'").get();
        expect({ sameSocket: lstatSync(lab.socket).ino === inode, replay, result })
          .toEqual({ sameSocket: true, replay: { rows: 1 }, result: 0 });
      } finally { primary.kill("SIGCONT"); }
      expect((await ask({ version: true }, lab.dir)).pid).toBe(primary.pid);
    } finally { db.close(); }
  } finally { await lab.close(); }
}, 10000);

test("daemon startup must not unlink a non-socket at its endpoint", async () => {
  const lab = fixture();
  try {
    writeFileSync(lab.socket, "keep");
    const contender = lab.start();
    const result = await Promise.race([contender.exited, Bun.sleep(2000).then(() => "running")]);
    expect(lstatSync(lab.socket).isFile()).toBeTrue();
    expect(readFileSync(lab.socket, "utf8")).toBe("keep");
    expect(result).toBe(1);
  } finally { await lab.close(); }
});

test("simultaneous recovery of a dead daemon leaves exactly one replacement", async () => {
  const lab = fixture();
  try {
    const old = lab.start();
    await waitDaemon(lab.dir);
    old.kill("SIGKILL");
    await old.exited;
    const candidates = Array.from({ length: 6 }, () => lab.start());
    await waitDaemon(lab.dir);
    await until("one replacement", () => candidates.filter(lab.running).length === 1);
    const [current] = candidates.filter(lab.running);
    expect((await ask({ version: true }, lab.dir)).pid).toBe(current!.pid);
    expect(candidates.filter(c => c !== current).every(c => c.exitCode === 0)).toBeTrue();
  } finally { await lab.close(); }
}, 12000);

for (const file of ["daemon.pid", "daemon.db"]) test("startup will not modify a redirected " + file, async () => {
  const lab = fixture();
  const target = join(lab.dir, "unrelated");
  try {
    if (file === "daemon.pid") writeFileSync(target, "keep");
    else {
      const db = new Database(target);
      db.run("CREATE TABLE chunks(value TEXT)");
      db.run("INSERT INTO chunks VALUES ('keep')");
      db.close();
    }
    const before = readFileSync(target);
    symlinkSync(target, join(lab.dir, file));
    const contender = lab.start();
    const result = await Promise.race([contender.exited, Bun.sleep(2000).then(() => "running")]);
    expect(readFileSync(target).equals(before)).toBeTrue();
    expect(existsSync(lab.socket)).toBeFalse();
    expect(result).toBe(1);
  } finally { await lab.close(); }
});

test("loss of the socket path does not release ownership of the live replay database", async () => {
  const lab = fixture();
  try {
    const primary = lab.start();
    await waitDaemon(lab.dir);
    rmSync(lab.socket);
    const other = lab.start();
    const result = await Promise.race([other.exited, Bun.sleep(1800).then(() => "running")]);
    expect(result).toBe(0);
    expect(readFileSync(join(lab.dir, "daemon.pid"), "utf8")).toBe(String(primary.pid));
    expect(lab.running(primary)).toBeTrue();
  } finally { await lab.close(); }
});

test("shutdown does not remove a replacement at the old socket path", async () => {
  const lab = fixture();
  try {
    const primary = lab.start();
    await waitDaemon(lab.dir);
    rmSync(lab.socket);
    writeFileSync(lab.socket, "replacement");
    primary.kill();
    await primary.exited;
    expect(readFileSync(lab.socket, "utf8")).toBe("replacement");
  } finally { await lab.close(); }
});

test("a live listener from an earlier version does not need to answer a version query", async () => {
  const lab = fixture();
  const server = createServer(socket => socket.resume()).listen(lab.socket);
  try {
    await once(server, "listening");
    const before = lstatSync(lab.socket).ino;
    const contender = lab.start();
    expect(await Promise.race([contender.exited, Bun.sleep(1800).then(() => "running")])).toBe(0);
    expect(lstatSync(lab.socket).ino).toBe(before);
  } finally {
    server.close();
    await lab.close();
  }
});

test("connections accepted during startup are handled as soon as the spool is ready", async () => {
  const lab = fixture();
  try {
    // Delay the real spool module in a disposable runtime. No daemon test
    // flags or changes to the user's service are needed.
    const child = lab.start(["-e", `
      Bun.plugin({ name: "delay-startup", setup(build) {
        build.onLoad({ filter: /spool[.]ts$/ }, ({path}) => ({
          loader: "ts", contents: 'import { writeFileSync } from "node:fs"; writeFileSync("opening", ""); await Bun.sleep(300);' +
            require("node:fs").readFileSync(path, "utf8"),
        }));
      }});
      const {serve} = await import(${JSON.stringify(join(import.meta.dir, "../src/daemon.ts"))});
      await serve();
    `]);
    await until("spool opening", () => existsSync(join(lab.dir, "../opening")));
    expect((await ask({ version: true }, lab.dir, 1500)).pid).toBe(child.pid);
  } finally { await lab.close(); }
}, 8000);
