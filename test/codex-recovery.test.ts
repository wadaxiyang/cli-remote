import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ask, waitDaemon } from "../src/daemon";
import { channel } from "../src/channel";
import pkg from "../package.json";
import { PROTOCOL, quote } from "../src/wire";

async function wait(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await Bun.sleep(25);
  }
  throw new Error("channel did not reach expected state");
}

async function fixture(interval = 30_000, linger = 900) {
  const home = mkdtempSync(join(tmpdir(), "codex-recovery-"));
  const dir = join(home, ".cli-remote");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  const center = crypto.randomUUID();
  mkdirSync(join(home, ".config/cli-remote"), { recursive: true });
  writeFileSync(join(home, ".config/cli-remote/node-id"), center);
  writeFileSync(join(home, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
  const main = join(import.meta.dir, "../src/main.ts");
  // Hold a real exclusive writer lock for the lifetime of the fixture relay.
  writeFileSync(join(home, ".local/bin/cli-remoted"), `#!/bin/sh
if [ "$1" = codex-recovery ]; then exec ${quote(process.execPath)} --no-env-file ${quote(main)} daemon "$@"; fi
exec flock -n -F "$PWD/writer" cat
`, { mode: 0o700 });
  const proc = Bun.spawn([process.execPath, "--no-env-file", "-e",
    'import { serve } from "./src/daemon"; await serve(undefined, ' + interval + ')'], {
    cwd: join(import.meta.dir, ".."), env: { HOME: home, PATH: "/usr/bin:/bin", CLI_REMOTE_LINGER_MS: String(linger) },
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
    return { socket, send, next: async () => JSON.parse((await lines.next()).value!) };
  };
  const spawn = { argv: ["cli-remoted", "codex-relay"], cwd: ".", env: {} };
  const start = () => open(1, { spawn });
  const locked = () => !Bun.spawnSync(["flock", "-n", join(home, "writer"), "true"]).success;
  return { home, center, main, start, spawn, dir, key, open, status, locked, close };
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

test("a preview belongs to one detached epoch, never to a live, shared or ambiguous writer", async () => {
  const lab = await fixture(30_000, 60_000);
  const worker = { id: crypto.randomUUID(), hostname: "lab", arch: "x64", version: pkg.version };
  const scope = { centerId: lab.center, worker };
  const owner = "b".repeat(64);
  const query = (extra = {}) => ask({ codexRecovery: { center: lab.center, worker: worker.id, owner, ...extra } }, lab.dir);
  try {
    const old = lab.open(1, { ...scope, spawn: lab.spawn });
    expect((await old.next()).type).toBe("ok");
    await old.next();
    old.send({ type: "codexOwner", owner, shared: false });
    old.send({ type: "activity", value: "approval" });
    await wait(async () => (await query()).activity === "approval");
    expect((await query({ worker: crypto.randomUUID() })).state).toBe("absent");
    expect((await query({ owner: "c".repeat(64) })).state).toBe("absent");
    expect((await query({ release: true })).state).toBe("connected");
    old.socket.destroy();
    await wait(async () => (await lab.status())[0]?.state === "detached");
    const preview = await query();
    expect(preview).toMatchObject({ state: "detached", lastActivity: "approval" });
    expect(JSON.stringify(await lab.status())).not.toContain(owner);
    const next = lab.open(2, scope);
    expect((await next.next()).type).toBe("ok");
    await next.next();
    expect((await query({ release: preview.disconnectId })).state).toBe("connected");
    next.socket.destroy();
    await wait(async () => (await lab.status())[0]?.state === "detached");
    expect((await query({ release: preview.disconnectId })).state).toBe("changed");
    const fresh = await query();
    const another = lab.open(1, { ...scope, id: "other", spawn: { ...lab.spawn, cwd: "other" } });
    await another.next();
    await another.next();
    another.send({ type: "codexOwner", owner, shared: false });
    await wait(async () => (await query()).state === "shared");
    expect((await query({ release: fresh.disconnectId })).state).toBe("shared");
    another.send({ type: "close" });
    await wait(async () => (await lab.status()).length === 1);
    const multi = lab.open(3, scope);
    await multi.next();
    await multi.next();
    multi.send({ type: "codexOwner", shared: true });
    await wait(async () => (await query()).state === "shared");
    multi.socket.destroy();
    await wait(async () => (await lab.status())[0]?.state === "detached");
    expect((await query()).state).toBe("shared");
    expect(lab.locked()).toBe(true);
  } finally { await lab.close(); }
});

test("worker CLI releases its own detached relay exactly once and leaves the other writer usable", async () => {
  const lab = await fixture(30_000, 60_000);
  const cwd = join(lab.home, "worker");
  const config = join(cwd, ".config/cli-remote");
  const ssh = join(cwd, "fake-ssh");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "machine.json"), JSON.stringify({ role: "worker", host: "fixture", lazy: true, centerId: lab.center }));
  writeFileSync(join(config, "node-id"), crypto.randomUUID());
  writeFileSync(ssh, `#!/bin/sh
for arg do cmd=$arg; done
export HOME=${quote(lab.home)}
exec sh -c "$cmd"
`, { mode: 0o700 });
  const env = { HOME: cwd, PATH: "/usr/bin:/bin", CLI_REMOTE_SSH: ssh, CLI_REMOTE_CENTER_ID: lab.center };
  const cli = async (extra: string[] = [], project = cwd, expected?: string) => {
    const p = Bun.spawn([process.execPath, "--no-env-file", lab.main, "codex", "recovery", "thread", "--json",
      ...extra], {
      cwd: project, env: { ...env, CLI_REMOTE_EXPECT_DISCONNECT: expected },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const out = await new Response(p.stdout).text();
    return { ok: await p.exited === 0, data: out ? JSON.parse(out) : undefined, error: await new Response(p.stderr).text() };
  };
  const door = `const s = require("node:net").connect(${JSON.stringify(join(lab.dir, "daemon.sock"))});
    process.stdin.pipe(s); s.pipe(process.stdout); s.on("close", () => process.exit(0));`;
  const src = join(import.meta.dir, "../src");
  const client = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { channel } from "${src}/channel";
    import { Sessions } from "${src}/sessions";
    const sessions = new Sessions("codex", "fixture", process.cwd());
    sessions.record("thread", { id: "thread" });
    const c = channel({ ssh: [process.execPath, "--no-env-file", "-e", ${JSON.stringify(door)}],
      spawn: ${JSON.stringify(lab.spawn)}, workerHost: "fixture", steal: false });
    c.openingThread();
    c.stdout.once("data", () => { c.registerSession("thread"); c.sendLine("ready"); });
    c.sendLine("hello");
  `], { cwd, env, stderr: "inherit" });
  try {
    await wait(async () => (await lab.status())[0]?.inSeq === 2);
    expect((await cli()).data).toMatchObject({ state: "connected" });
    expect((await cli(["--release"])).ok).toBe(false);
    expect((await cli(["--host", "elsewhere", "--release"])).ok).toBe(false);
    expect((await cli(["--release"], lab.home)).ok).toBe(false);
    const live = lab.open(1, { spawn: { ...lab.spawn, cwd: "other" } });
    expect((await live.next()).type).toBe("ok");
    await live.next();
    client.kill("SIGKILL");
    await client.exited;
    await wait(async () => (await lab.status())[0]?.state === "detached");
    expect(lab.locked()).toBe(true);
    const first = (await cli()).data;
    expect(first.state).toBe("detached");
    expect(first.confirm).toBeUndefined();
    expect(typeof first.disconnectId).toBe("string");
    const plain = Bun.spawnSync([process.execPath, "--no-env-file", lab.main, "codex", "recovery", "thread"],
      { cwd, env, stdin: "ignore", timeout: 5000 });
    expect(plain.success).toBe(true);
    expect(plain.stdout.toString()).toContain("--release");
    expect(plain.stdout.toString()).not.toContain(first.disconnectId);
    expect((await cli()).data.disconnectId).toBe(first.disconnectId);
    expect((await cli(["--release"], cwd, crypto.randomUUID())).ok).toBe(false);
    expect(lab.locked()).toBe(true);
    // Paseo supplies only the disconnect it displayed, with no stdin.
    const release = () => cli(["--release"], cwd, first.disconnectId);
    const results = await Promise.all([release(), release()]);
    expect(results.filter(r => r.ok).map(r => r.data)).toEqual([{ state: "released" }]);
    expect(lab.locked()).toBe(false);
    expect((await cli()).data.state).toBe("absent");
    expect(await lab.status()).toMatchObject([{ id: "test", state: "running" }]);
    live.send({ type: "in", seq: 1, line: "still running" });
    await live.next();
    expect((await live.next()).line).toBe("still running");
  } finally { client.kill(); await client.exited; await lab.close(); }
}, 15000);

test("replacing a blocked Codex transport cannot bypass child input backpressure", async () => {
  const lab = await fixture();
  const hold = join(lab.home, "hold-input");
  try {
    writeFileSync(hold, "");
    // Do not open stdin until the final attachment. Emit lengths only.
    const sink = `
      import { existsSync } from "node:fs";
      import { createInterface } from "node:readline";
      while (existsSync(process.env.HOME + "/hold-input")) await Bun.sleep(5);
      for await (const line of createInterface({input: process.stdin})) console.log(line.length);
    `;
    writeFileSync(join(lab.home, ".local/bin/cli-remoted"),
      "#!/bin/sh\nexec " + quote(process.execPath) + " --no-env-file -e " + quote(sink) + "\n");
    const first = lab.start();
    expect(await first.next()).toMatchObject({ type: "ok", in: 0 });
    expect((await first.next()).type).toBe("replayed");
    const bytes = 2 * 1024 * 1024;
    first.send({ type: "in", seq: 1, line: "x".repeat(bytes) });
    expect(await first.next()).toMatchObject({ type: "ack_in", seq: 1 });
    const [initial] = await lab.status();
    for (let epoch = 2; epoch <= 14; ++epoch) {
      const next = lab.open(epoch);
      expect(await next.next()).toMatchObject({ type: "ok", in: 1 });
      expect((await next.next()).type).toBe("replayed");
      next.send({ type: "in", seq: 2, line: epoch === 14 ? "second" : "superseded" });
      next.send({ type: "in", seq: 2, line: "duplicate" });
      next.send({ type: "in", seq: 3, line: "third" });
      const [active] = await lab.status();
      expect(active.pid).toBe(initial.pid);
      if (epoch !== 14) continue;
      rmSync(hold);
      const received = [];
      for (let n = 0; n < 5; ++n) received.push(await next.next());
      expect(received.filter(m => m.type === "ack_in").map(m => m.seq)).toEqual([2, 3]);
      expect(received.filter(m => m.type === "out").map(m => [m.seq, m.line]))
        .toEqual([[1, String(bytes)], [2, "6"], [3, "5"]]);
      expect((await lab.status())[0]).toMatchObject({ inSeq: 3, outSeq: 3 });
    }
  } finally { rmSync(hold, { force: true }); await lab.close(); }
}, 10000);

test("close and liveness replies still pass a blocked writer without submitting queued input", async () => {
  const lab = await fixture(100);
  try {
    writeFileSync(join(lab.home, ".local/bin/cli-remoted"), "#!/bin/sh\nexec sleep 20\n");
    const first = lab.start();
    expect((await first.next()).type).toBe("ok");
    expect((await first.next()).type).toBe("replayed");
    first.send({ type: "in", seq: 1, line: "x".repeat(2 * 1024 * 1024) });
    const answer = (p: {probe: number}) => first.send({ type: "codexAlive", probe: p.probe });
    let ack = await first.next();
    while (ack.type === "codexProbe") { answer(ack); ack = await first.next(); }
    expect(ack).toMatchObject({ type: "ack_in", seq: 1 });
    for (let seq = 2; seq <= 10; ++seq) first.send({ type: "in", seq, line: "queued" });
    for (let i = 0; i < 4; ++i) {
      const probe = await first.next();
      expect(probe.type).toBe("codexProbe");
      answer(probe);
    }
    expect((await lab.status())[0]).toMatchObject({ state: "running", inSeq: 1 });
    first.send({ type: "close" });
    await wait(async () => !(await lab.status()).length);
  } finally { await lab.close(); }
}, 10000);

test("blocked non-Codex input cannot hide a disconnected worker from expiry", async () => {
  const lab = await fixture(30000, 500);
  try {
    writeFileSync(join(lab.home, ".local/bin/cli-remoted"), "#!/bin/sh\nexec sleep 20\n");
    const first = lab.open(1, { codexEpoch: undefined, spawn: { ...lab.spawn, argv: ["cli-remoted", "worker-acp"] } });
    expect((await first.next()).type).toBe("ok");
    expect((await first.next()).type).toBe("replayed");
    first.send({ type: "in", seq: 1, line: "x".repeat(2 * 1024 * 1024) });
    expect(await first.next()).toMatchObject({ type: "ack_in", seq: 1 });
    first.send({ type: "in", seq: 2, line: "unconfirmed" });
    first.socket.end();
    await wait(async () => (await lab.status())[0]?.state === "detached");
    expect((await lab.status())[0]?.inSeq).toBe(1);
    await wait(async () => !(await lab.status()).length);
  } finally { await lab.close(); }
}, 10000);
