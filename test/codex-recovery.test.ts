import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ask, waitDaemon } from "../src/daemon";
import { channel } from "../src/channel";
import { PROTOCOL } from "../src/wire";

async function wait(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error("channel did not reach expected state");
}

async function fixture(interval = 30_000) {
  const home = mkdtempSync(join(tmpdir(), "codex-recovery-"));
  const dir = join(home, ".cli-remote");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  // Hold a real exclusive writer lock for the lifetime of the fixture relay.
  writeFileSync(join(home, ".local/bin/cli-remoted"), '#!/bin/sh\nexec flock -n -F "$HOME/writer" cat\n', { mode: 0o700 });
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e",
    'import { serve } from "./src/daemon"; await serve(undefined, ' + interval + ')'], {
    cwd: join(import.meta.dir, ".."), env: { HOME: home, PATH: "/usr/bin:/bin", CLI_REMOTE_LINGER_MS: "900" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const sockets: Socket[] = [];
  const status = async () => (await ask({ status: true }, dir)).instances;
  const close = async () => {
    sockets.forEach(s => s.destroy());
    proc.kill();
    await proc.exited;
    rmSync(home, { recursive: true, force: true });
  };
  try { await waitDaemon(dir); } catch (e) { await close(); throw e; }
  const key = crypto.randomUUID();
  const open = (epoch: number, extra = {}) => {
    const socket = connect(join(dir, "daemon.sock"));
    sockets.push(socket);
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const send = (msg: object) => socket.write(JSON.stringify(msg) + "\n");
    send({ type: "hello", id: "test", protocol: PROTOCOL, out: 0, replay: true,
      attachKey: key, codexEpoch: epoch, ...extra });
    return { send, next: async () => JSON.parse((await lines.next()).value!) };
  };
  const spawn = { argv: ["cli-remoted", "codex-relay"], cwd: ".", env: {} };
  const start = () => open(1, { spawn });
  const locked = () => !Bun.spawnSync(["flock", "-n", join(home, "writer"), "true"]).success;
  return { start, spawn, dir, key, open, status, locked, close };
}

test("only a newer transport of the original Codex channel can resume a half-open writer", async () => {
  const lab = await fixture();
  try {
    const old = lab.start();
    expect((await old.next()).type).toBe("ok");
    await old.next();
    old.send({ type: "in", seq: 1, line: "once" });
    expect((await old.next()).type).toBe("ack_in");
    expect((await old.next()).line).toBe("once");
    const [before] = await lab.status();
    expect(JSON.stringify(before)).not.toContain(lab.key);
    expect(lab.locked()).toBe(true);
    for (const invalid of [{ attachKey: crypto.randomUUID() }, { steal: true }, { worker: { id: "other" } },
      { codexEpoch: 1 }, { codexEpoch: undefined }, { out: 2 }]) {
      expect((await lab.open(2, invalid).next()).type).toBe("error");
    }
    const next = lab.open(3);
    expect(await next.next()).toMatchObject({ type: "ok", in: 1 });
    expect(await next.next()).toMatchObject({ type: "out", line: "once", seq: 1 });
    expect((await next.next()).type).toBe("replayed");
    expect((await lab.open(2).next()).type).toBe("error");
    next.send({ type: "in", seq: 1, line: "duplicate" });
    next.send({ type: "in", seq: 2, line: "next" });
    expect((await next.next()).seq).toBe(2);
    expect((await next.next()).line).toBe("next");
    expect((await lab.status())[0].pid).toBe(before.pid);
    next.send({ type: "close" });
    for (let i = 0; i < 50 && lab.locked(); i++) await Bun.sleep(20);
    expect(lab.locked()).toBe(false);
  } finally { await lab.close(); }
});

test("a silent Codex connection loses stale activity, keeps replay through retention, then releases the lock", async () => {
  const lab = await fixture(100);
  try {
    const old = lab.start();
    await old.next();
    await old.next();
    old.send({ type: "activity", value: "running" });
    await wait(async () => (await lab.status())[0]?.activity === "running");
    expect((await old.next()).type).toBe("codexProbe");
    await wait(async () => (await lab.status())[0]?.state === "detached");
    const [detached] = await lab.status();
    expect(detached.state).toBe("detached");
    expect(detached.activity).toBeUndefined();
    expect(lab.locked()).toBe(true);
    await wait(async () => !(await lab.status()).length && !lab.locked());
    expect(await lab.status()).toEqual([]);
    expect(lab.locked()).toBe(false);
  } finally { await lab.close(); }
});

test("a live Codex channel answers probes and rejoins the same writer after one-sided SSH loss", async () => {
  const lab = await fixture(400);
  const peers: Socket[] = [];
  const proxy = createServer(local => {
    const remote = connect(join(lab.dir, "daemon.sock"));
    peers.push(local, remote);
    // Leave the daemon-facing end alive when the worker-facing end fails.
    local.pipe(remote, { end: false });
    remote.pipe(local);
  });
  const path = join(lab.dir, "proxy");
  const controller = new AbortController();
  try {
    proxy.listen(path);
    await once(proxy, "listening");
    const script = `
      const s = require("node:net").connect(${JSON.stringify(path)});
      process.stdin.pipe(s);
      s.pipe(process.stdout);
      s.on("close", () => process.exit(0));
    `;
    const client = channel({ ssh: [process.execPath, "--no-env-file", "-e", script],
      spawn: lab.spawn, workerHost: "fixture", signal: controller.signal, steal: false });
    client.on("error", err => { if (!controller.signal.aborted) throw err; });
    let activity: "running" | "approval" | "idle" = "running";
    client.drainWhenIdle(() => activity === "idle", () => {}, () => activity);
    let result = "";
    client.stdout!.on("data", chunk => { result += chunk; });
    client.sendLine!("before");
    await wait(async () => result === "before\n" && (await lab.status())[0]?.activity === "running");
    const [before] = await lab.status();
    activity = "approval";
    peers[0].destroy();
    await wait(async () => peers.length === 4 && (await lab.status())[0]?.activity === "approval");
    client.sendLine!("after");
    await wait(async () => result === "before\nafter\n");
    activity = "idle";
    await wait(async () => (await lab.status())[0]?.activity === "idle");
    await Bun.sleep(1400);
    expect(await lab.status()).toMatchObject([{ pid: before.pid, state: "running", activity: "idle", inSeq: 2, outSeq: 2 }]);
    expect(peers.length).toBe(4);
    expect(result).toBe("before\nafter\n");
    controller.abort();
    await wait(async () => !(await lab.status()).length && !lab.locked());
  } finally {
    controller.abort();
    proxy.close();
    peers.forEach(s => s.destroy());
    await lab.close();
  }
}, 12000);
