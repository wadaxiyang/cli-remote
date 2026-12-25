import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { connect } from "node:net";
import { join } from "node:path";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { ask } from "../src/daemon";
import { DEFAULT_SPOOL_BYTES, PROTOCOL, quote, type ServerMsg } from "../src/wire";
import { laboratory } from "./e2e/reliability";
import { until } from "./e2e/transport";
import pkg from "../package.json";

const spawn = { cwd: ".", argv: ["/bin/cat"], env: {} };
type Lab = Awaited<ReturnType<typeof laboratory>>;
function door(lab: Lab, id: string, params: object) {
  const socket = connect(join(lab.state, "daemon.sock"));
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const send = (msg: unknown) => socket.write(JSON.stringify(msg) + "\n");
  const next = async (): Promise<ServerMsg> => {
    const line = await lines.next();
    if (line.done) throw Error("door closed without reply");
    return JSON.parse(line.value);
  };
  send({ type: "hello", id, protocol: PROTOCOL, replay: true, out: 0, ...params });
  return { socket, send, next, async ready(n = 0) {
    expect(await next()).toMatchObject({ type: "ok", in: n });
    expect(await next()).toMatchObject({ type: "replayed" });
  } };
}

test("a peer keeping its write side open cannot retain completed daemon control replies", async () => {
  const lab = await laboratory(false);
  const clients: ReturnType<typeof connect>[] = [];
  try {
    const { pid } = await lab.status();
    const fds = () => readdirSync("/proc/" + pid + "/fd").length;
    const before = fds();
    await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise<void>((resolve, reject) => {
      const s = connect({ path: join(lab.state, "daemon.sock"), allowHalfOpen: true });
      clients.push(s);
      let response = "";
      s.on("data", data => { response += data; });
      s.on("error", reject).once("end", () => {
        try {
          const reply = JSON.parse(response);
          if (i % 2) expect(reply.code).toBe("refused");
          else expect(reply.pid).toBe(pid);
          resolve();
        } catch (error) { reject(error); }
      });
      s.write(i % 2 ? "invalid\n" : '{"version":true}\n');
    })));
    await until("completed daemon clients released", () => fds() <= before, 1500);
    expect((await lab.status()).pid).toBe(pid);
  } finally {
    for (const s of clients) s.destroy();
    await lab.close();
  }
});

test("the daemon bounds an incomplete first frame while a confirmed idle session survives", async () => {
  const lab = await laboratory(false);
  const idle = door(lab, "steady", { spawn });
  const pending = [connect(join(lab.state, "daemon.sock")), connect(join(lab.state, "daemon.sock"))];
  try {
    for (const socket of pending) socket.on("error", () => {}).resume();
    pending[1]!.write('{"type":');
    await idle.ready();
    await until("incomplete handshakes closed", () => pending.every(s => s.destroyed), 7000);
    idle.send({ type: "in", seq: 1, line: "still here" });
    expect(await idle.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await idle.next()).toMatchObject({ type: "out", seq: 1, line: "still here" });
    idle.send({ type: "close" });
  } finally {
    idle.socket.destroy();
    for (const s of pending) s.destroy();
    await lab.close();
  }
}, 10000);

test("an unterminated child output is bounded before spooling and does not stop a sibling", async () => {
  const lab = await laboratory(false);
  const idle = door(lab, "sibling", { spawn });
  const large = door(lab, "oversize", { spawn: { ...spawn, argv: ["/bin/sh", "-c",
    "printf 'complete\\n'; head -c " + (DEFAULT_SPOOL_BYTES + 1) + " /dev/zero; exec sleep 20"] } });
  try {
    await idle.ready();
    await large.ready();
    expect(await large.next()).toMatchObject({ type: "out", seq: 1, line: "complete" });
    const failure = await Promise.race([large.next(), Bun.sleep(3000).then(() => "blocked")]);
    expect(failure).toEqual({ type: "error", code: "refused", message: "daemon output line too long" });
    await until("oversize writer stopped", async () => {
      const { instances, closing } = await lab.status();
      return !closing && instances.length === 1 && instances[0]?.id === "sibling";
    });
    idle.send({ type: "in", seq: 1, line: "ok" });
    expect(await idle.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await idle.next()).toMatchObject({ type: "out", seq: 1, line: "ok" });
    idle.send({ type: "close" });
  } finally {
    idle.socket.destroy();
    large.socket.destroy();
    await lab.close();
  }
}, 10000);

test("a detached instance cannot be claimed with a changed or omitted worker identity", async () => {
  const lab = await laboratory(false);
  const worker = { id: crypto.randomUUID(), hostname: "a", arch: "x64", version: pkg.version };
  try {
    const first = door(lab, "owned", { spawn, worker });
    await first.ready();
    first.send({ type: "in", seq: 1, line: "marker" });
    expect(await first.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await first.next()).toMatchObject({ type: "out", seq: 1 });
    first.socket.destroy();
    await until("detach", async () => (await lab.status()).instances[0]?.state === "detached");
    for (const wrong of [{ ...worker, id: crypto.randomUUID() }, undefined]) {
      const stranger = door(lab, "owned", { worker: wrong, steal: true });
      try { expect(await stranger.next()).toMatchObject({ type: "error", code: "refused" }); }
      finally { stranger.socket.destroy(); }
    }
    const owner = door(lab, "owned", { worker });
    expect(await owner.next()).toMatchObject({ type: "ok", in: 1 });
    expect(await owner.next()).toMatchObject({ type: "out", seq: 1, line: "marker" });
    expect(await owner.next()).toMatchObject({ type: "replayed", out: 1 });
    owner.socket.end('{"type":"close"}\n');
  } finally { await lab.close(); }
});

test("closing a child cannot put late shutdown output back in the spool", async () => {
  const lab = await laboratory(false);
  try {
    const proc = door(lab, "late", { spawn: { ...spawn, argv: [process.execPath, "-e", `
      process.once("SIGTERM", () => { console.log("late"); process.exit(0); });
      console.log("ready"); setInterval(() => {}, 1000);
    `] } });
    await proc.ready();
    expect(await proc.next()).toMatchObject({ type: "out", line: "ready" });
    proc.socket.end('{"type":"close"}\n');
    await until("reap", async () => {
      const s = await lab.status();
      return !s.instances.length && !s.closing;
    });
    const db = new Database(join(lab.state, "daemon.db"), { readonly: true });
    try { expect(db.query("SELECT COUNT(*) n FROM lines").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
  } finally { await lab.close(); }
});

test("a non-object control frame cannot take down a different running instance", async () => {
  const lab = await laboratory(false);
  try {
    const live = door(lab, "other", { spawn });
    await live.ready();
    const socket = connect(join(lab.state, "daemon.sock"));
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.end("null\n");
    const reply = await lines.next();
    expect(reply.done).toBeFalse();
    expect(JSON.parse(reply.value!)).toMatchObject({ type: "error", code: "refused" });
    live.send({ type: "in", seq: 1, line: "still running" });
    expect(await live.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await live.next()).toMatchObject({ type: "out", line: "still running" });
    live.socket.end('{"type":"close"}\n');
  } finally { await lab.close(); }
});

test("daemon rejects replay after capacity loss, missing middle row and expiry", async () => {
  const lab = await laboratory(false, { CLI_REMOTE_SPOOL_BYTES: "32", CLI_REMOTE_LINGER_MS: "500" });
  try {
    for (const id of ["trim", "hole", "expire"]) {
      const first = door(lab, id, { spawn });
      await first.ready();
      for (let seq = 1; seq <= 3; seq++) {
        first.send({ type: "in", seq, line: id === "trim" ? "x".repeat(16) : "line" });
        expect(await first.next()).toMatchObject({ type: "ack_in", seq });
        expect(await first.next()).toMatchObject({ type: "out", seq });
      }
      first.socket.destroy();
      const instance = async () => (await lab.status()).instances.find(i => i.id === id);
      await until("detach", async () => (await instance())?.state === "detached");
      if (id === "expire") await until("expiry", async () => !await instance());
      if (id === "hole") {
        const db = new Database(join(lab.state, "daemon.db"));
        try { expect(db.run("DELETE FROM lines WHERE id='hole' AND seq=2").changes).toBe(1); }
        finally { db.close(); }
      }
      const next = door(lab, id, {});
      try {
        if (id === "hole") {
          expect(await next.next()).toMatchObject({ type: "ok", in: 3 });
          expect(await next.next()).toMatchObject({ type: "out", seq: 1 });
        }
        expect(await next.next()).toMatchObject({ type: "error", code: "gone",
          message: id === "expire" ? "session not found" : id === "hole" ? "daemon replay failed or incomplete" : "output sequence out of range or trimmed" });
      } finally { next.socket.destroy(); }
      await ask({ kill: id }, lab.state);
    }
  } finally { await lab.close(); }
});

for (const fault of ["launcher exit", "cancel"])
test("daemon reaps helpers left by " + fault + " without disturbing another instance", async () => {
  const lab = await laboratory(false);
  const marker = (name: string) => join(lab.center, name);
  let pid = 0;
  try {
    const sibling = door(lab, "sibling", { spawn });
    await sibling.ready();
    const helper = `
      import { existsSync, writeFileSync } from "node:fs";
      process.on("SIGTERM", () => writeFileSync("term", ""));
      writeFileSync("ready", String(process.pid));
      setInterval(() => { if (existsSync("cleanup")) process.exit(0); }, 25);
      setTimeout(() => process.exit(0), 9000);
    `;
    const script = quote(process.execPath) + " --no-env-file -e " + quote(helper) +
      (fault === "cancel" ? " >/dev/null 2>&1" : "") +
      " &\nwhile ! test -s ready; do sleep .01; done\n" + (fault === "cancel" ? "wait" : "exit 13");
    const parent = door(lab, "parent", { spawn: { ...spawn, argv: ["/bin/sh", "-c", script] } });
    await parent.ready();
    await until("helper ready", () => existsSync(marker("ready")) && Number(readFileSync(marker("ready"), "utf8")) > 1);
    pid = Number(readFileSync(marker("ready"), "utf8"));
    if (fault === "cancel") parent.send({ type: "close" });
    await until("helper received TERM", () => existsSync(marker("term")), 1500);
    if (fault === "cancel") expect((await lab.status()).closing).toBe(1);
    await until("helper reaped", () => !existsSync("/proc/" + pid), 4000);
    if (fault === "launcher exit") expect(await parent.next()).toMatchObject({ type: "exit", code: 13 });
    await until("closing finished", async () => !(await lab.status()).closing);
    expect((await lab.status()).instances.map(i => i.id)).toEqual(["sibling"]);
    sibling.send({ type: "in", seq: 1, line: "alive" });
    expect(await sibling.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await sibling.next()).toMatchObject({ type: "out", seq: 1, line: "alive" });
    sibling.send({ type: "close" });
  } finally {
    writeFileSync(marker("cleanup"), "");
    try { if (pid) await until("fixture cleanup", () => !existsSync("/proc/" + pid)); }
    finally { await lab.close(); }
  }
}, 12000);

test("daemon stop reaps a relay that ignores SIGTERM before reporting exit", async () => {
  const lab = await laboratory(false);
  try {
    const slow = door(lab, "slow", { spawn: { ...spawn, argv: [process.execPath, "-e", `
      process.on("SIGTERM", () => {});
      console.log("ready");
      setTimeout(() => process.exit(0), 5000);
    `] } });
    await slow.ready();
    expect(await slow.next()).toMatchObject({ type: "out", line: "ready" });
    const pid = (await lab.status()).instances[0]!.pid!;
    await ask({ stop: true }, lab.state);
    await lab.exited();
    const reaped = !existsSync("/proc/" + pid);
    // Even the original implementation leaves no permanent test child.
    if (!reaped) await until("test child deadline", () => !existsSync("/proc/" + pid), 6000);
    expect(reaped).toBeTrue();
  } finally { await lab.close(); }
}, 9000);

test("a session id from daemon status cannot replace the original connection key", async () => {
  const lab = await laboratory(false);
  const attachKey = crypto.randomUUID();
  try {
    const live = door(lab, "keyed", { spawn, attachKey });
    await live.ready();
    expect(JSON.stringify(await lab.status())).not.toContain(attachKey);
    for (const wrong of [undefined, crypto.randomUUID()]) {
      const other = door(lab, "keyed", { attachKey: wrong, steal: true });
      try { expect(await other.next()).toMatchObject({ type: "error", code: "refused" }); }
      finally { other.socket.destroy(); }
    }
    live.send({ type: "in", seq: 1, line: "still owned" });
    expect(await live.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await live.next()).toMatchObject({ type: "out", line: "still owned" });
    live.socket.end('{"type":"close"}\n');
  } finally { await lab.close(); }
});

test("one input cursor cannot submit multiple lines or skip an earlier input", async () => {
  const lab = await laboratory(false);
  try {
    const first = door(lab, "input", { spawn });
    await first.ready();
    first.send({ type: "in", seq: 1, line: "once" });
    expect(await first.next()).toMatchObject({ type: "ack_in", seq: 1 });
    expect(await first.next()).toMatchObject({ type: "out", seq: 1, line: "once" });
    first.send({ type: "in", seq: 1, line: "duplicate" });
    first.send({ type: "in", seq: 3, line: "gap" });
    expect(await first.next()).toMatchObject({ type: "error", code: "refused", message: "gap in daemon input" });
    first.socket.destroy();
    await until("detach", async () => (await lab.status()).instances[0]?.state === "detached");
    const next = door(lab, "input", { out: 1 });
    await next.ready(1);
    next.send({ type: "in", seq: 2, line: "second\nthird" });
    expect(await next.next()).toMatchObject({ type: "error", code: "refused", message: "invalid in message" });
    next.socket.destroy();
    await until("detach", async () => (await lab.status()).instances[0]?.state === "detached");
    const last = door(lab, "input", { out: 1 });
    await last.ready(1);
    last.send({ type: "in", seq: 2, line: "second" });
    expect(await last.next()).toMatchObject({ type: "ack_in", seq: 2 });
    expect(await last.next()).toMatchObject({ type: "out", seq: 2, line: "second" });
    last.socket.end('{"type":"close"}\n');
  } finally { await lab.close(); }
});

test("unwritable worker registry does not discard the attaching worker identity", async () => {
  const lab = await laboratory(false);
  const worker = { id: crypto.randomUUID(), hostname: "a", arch: "x64", version: pkg.version };
  const attachKey = crypto.randomUUID();
  try {
    // Make the optional roster unavailable without changing permissions or filling a disk.
    writeFileSync(join(lab.state, "workers"), "");
    const live = door(lab, "worker", { spawn, attachKey, worker });
    await live.ready();
    live.socket.destroy();
    await until("detach", async () => (await lab.status()).instances[0]?.state === "detached");
    const other = door(lab, "worker", { attachKey, worker: { ...worker, id: crypto.randomUUID() } });
    try { expect(await other.next()).toMatchObject({ type: "error", code: "refused" }); }
    finally { other.socket.destroy(); }
    const same = door(lab, "worker", { attachKey, worker });
    await same.ready();
    same.socket.end('{"type":"close"}\n');
  } finally { await lab.close(); }
});

test("a temporary SQLite writer during shutdown cannot pin replay rows or erase a replacement", async () => {
  const lab = await laboratory(false);
  const db = new Database(join(lab.state, "daemon.db"));
  try {
    const echo = async (id: string, text: string) => {
      const client = door(lab, id, { spawn });
      await client.ready();
      client.send({ type: "in", seq: 1, line: text });
      expect(await client.next()).toMatchObject({ type: "ack_in", seq: 1 });
      expect(await client.next()).toMatchObject({ type: "out", seq: 1, line: text });
      return client;
    };
    const gone = await echo("gone", "old");
    const original = await echo("reused", "old");
    const live = await echo("live", "unrelated");
    db.run("BEGIN IMMEDIATE");
    try {
      for (const peer of [gone, original]) peer.socket.end('{"type":"close"}\n');
      await until("closed while database busy", async () => (await lab.status()).instances.length === 1);
      const premature = door(lab, "reused", { spawn });
      try { expect(await premature.next()).toMatchObject({ type: "error", code: "refused", message: "replay cleanup pending" }); }
      finally { premature.socket.destroy(); }
    } finally { db.run("ROLLBACK"); }
    const replacement = await echo("reused", "new");
    const query = db.query("SELECT id, line FROM lines ORDER BY id");
    await until("closed replay rows released", () => query.all().length === 2, 1500);
    expect(query.all()).toEqual([{ id: "live", line: "unrelated" }, { id: "reused", line: "new" }]);
    for (const peer of [replacement, live]) peer.socket.end('{"type":"close"}\n');
    await until("all rows released", () => query.all().length === 0);
  } finally {
    db.close();
    await lab.close();
  }
}, 10000);

test("a failed spool write cannot leave obsolete prefixes outside the replay limit", async () => {
  const lab = await laboratory(false, { CLI_REMOTE_SPOOL_BYTES: "32" });
  const db = new Database(join(lab.state, "daemon.db"));
  try {
    const id = "intermittent";
    const first = door(lab, id, { spawn });
    await first.ready();
    for (let seq = 1; seq <= 5; seq++) {
      const locked = !(seq % 2);
      if (locked) db.run("BEGIN IMMEDIATE");
      try {
        first.send({ type: "in", seq, line: "x".repeat(15) });
        expect(await first.next()).toMatchObject({ type: "ack_in", seq });
        expect(await first.next()).toMatchObject({ type: "out", seq });
      } finally { if (locked) db.run("ROLLBACK"); }
    }
    first.socket.destroy();
    await until("detach after writer", async () => (await lab.status()).instances[0]?.state === "detached");
    const old = door(lab, id, { out: 3 });
    try { expect(await old.next()).toMatchObject({ type: "error", code: "gone" }); }
    finally { old.socket.destroy(); }
    const current = door(lab, id, { out: 4 });
    expect(await current.next()).toMatchObject({ type: "ok", in: 5 });
    expect(await current.next()).toMatchObject({ type: "out", seq: 5, line: "x".repeat(15) });
    expect(await current.next()).toMatchObject({ type: "replayed", out: 5, bytes: 16 });
    expect(db.query("SELECT seq, bytes FROM lines ORDER BY seq").all()).toEqual([{ seq: 5, bytes: 16 }]);
    current.socket.end('{"type":"close"}\n');
  } finally {
    db.close();
    await lab.close();
  }
});
