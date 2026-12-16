import { Database } from "bun:sqlite";
import { workspaceId } from "../src/platform";
import { expect, test } from "bun:test";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWorker, encodeWorker, type Worker } from "../src/registry";
import { encodeMsg, PROTOCOL, quote } from "../src/wire";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cli-workers-"));
  const entry = join(import.meta.dir, "../src/main.ts");
  const center = join(dir, "center"), a = join(dir, "a"), b = join(dir, "b");
  for (const path of [a, b, center]) mkdirSync(path);
  const shim = join(center, ".local/bin/cli-remoted");
  mkdirSync(join(center, ".local/bin"), { recursive: true });
  mkdirSync(join(center, ".config/cli-remote"), { recursive: true });
  writeFileSync(join(center, ".config/cli-remote/machine.json"), '{"role":"center"}');
  writeFileSync(shim, `#!/bin/sh
exec ${quote(process.execPath)} --no-env-file ${quote(entry)} daemon "$@"
`, { mode: 0o700 });
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh
while [ "$#" -gt 2 ]; do shift; done
case "$1" in
  old) echo '{"role":"center","protocol":2,"version":"0.1.0"}'; exit 0 ;;
  offline) exit 1 ;;
esac
export HOME=${quote(center)}
cd "$HOME"
exec sh -c "$2"
`, { mode: 0o700 });
  function run(home: string, ...args: string[]) {
    return Bun.spawnSync([process.execPath, "--no-env-file", entry, ...args], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, CLI_REMOTE_NO_SYSTEMD: "1", CLI_REMOTE_SSH: ssh },
      stdin: "ignore", timeout: 5000,
    });
  }
  function ok(home: string, ...args: string[]) {
    const r = run(home, ...args);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString();
  }
  const bind = (home: string, host = "box") => ok(home, "init", "worker", "--host", host, "--lazy");
  const rows = () => JSON.parse(ok(center, "workers", "--json")).workers;
  const close = () => {
    if (existsSync(join(center, ".cli-remote/daemon.sock"))) run(center, "daemon", "stop");
    rmSync(dir, { recursive: true, force: true });
  };
  return { center, a, b, run, ok, bind, rows, close, ssh };
}

test("registration separates same-name workers, respects overrides, aliases and offline unbind", () => {
  const { center, a, b, run, ok, bind, rows, close, ssh } = fixture();
  try {
    expect(bind(a)).toContain("center daemon: unavailable");
    const [first] = rows();
    expect(first.active).toBeNull();
    bind(a, "other-alias");
    expect(rows()).toHaveLength(1);
    expect(rows()[0].id).toBe(first.id);
    bind(b);
    expect(rows()).toHaveLength(2);
    expect(rows()[0].hostname).toBe(first.hostname);
    expect(rows()[0].id).not.toBe(first.id);
    expect(run(a, "workers").success).toBeFalse();
    expect(run(center, "unbind").success).toBeFalse();
    expect(run(center, "workers", "remove", "../machine").success).toBeFalse();
    ok(center, "workers", "remove", first.id);
    ok(a, "status", "--json", "--host", "different");
    expect(rows()).toHaveLength(1);
    ok(a, "update");
    expect(rows()).toHaveLength(2);
    expect(rows()[0].lastSeen > first.lastSeen).toBeTrue();
    expect(run(a, "init", "worker", "--host", "offline", "--lazy").success).toBeFalse();
    expect(ok(a, "status")).toContain("center: other-alias");
    ok(b, "unbind");
    expect(rows()).toHaveLength(1);
    const mismatch = run(b, "init", "worker", "--host", "old", "--lazy");
    expect(mismatch.success).toBeFalse();
    expect(mismatch.stderr.toString()).toContain("worker version differs");
    expect(ok(b, "status")).toContain("unconfigured");
    writeFileSync(ssh, "#!/bin/sh\nexit 1\n");
    expect(ok(a, "status")).toContain("connection: unavailable");
    expect(JSON.parse(ok(a, "status", "--json")).host).toBe("other-alias");
    const offline = run(a, "unbind");
    expect(offline.success).toBeTrue();
    expect(offline.stderr.toString()).toContain("workers remove");
    expect(ok(a, "status")).toContain("unconfigured");
    expect(rows()).toHaveLength(1);
  } finally { close(); }
}, 30000);

test("registration input cannot inject paths or terminal controls", () => {
  const worker: Worker = { id: crypto.randomUUID(), hostname: "box", arch: "arm64", version: "0.1.1" };
  expect(decodeWorker(encodeWorker(worker))).toEqual(worker);
  for (const value of [{ id: "../file" }, { hostname: "a\x1b[2J" }, { hostname: "x\ny" }, { version: "1;2" }]) {
    expect(() => decodeWorker(encodeWorker({ ...worker, ...value }))).toThrow();
  }
});

test("daemon counts live and detached worker channels without changing reconnect semantics", async () => {
  const { center, a, ok, bind, rows, close } = fixture();
  try {
    ok(center, "daemon", "install");
    expect(bind(a)).toContain("center daemon: running");
    const { id, hostname, arch, version } = rows()[0];
    const worker = { id, hostname, arch, version };
    async function attach(start: boolean) {
      const socket = connect(join(center, ".cli-remote/daemon.sock"));
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      socket.write(encodeMsg({ type: "hello", protocol: PROTOCOL, worker, id: "channel", out: 0,
        spawn: start ? { cwd: ".", argv: ["/bin/cat"], env: {} } : undefined }));
      expect(JSON.parse((await lines.next()).value!).type).toBe("ok");
      return socket;
    }
    const first = await attach(true);
    expect(rows()[0]).toMatchObject({ active: 1, detached: 0 });
    first.destroy();
    for (let i = 0; i < 20 && rows()[0].detached !== 1; i++) await Bun.sleep(20);
    expect(rows()[0]).toMatchObject({ active: 0, detached: 1 });
    const second = await attach(false);
    expect(rows()[0]).toMatchObject({ active: 1, detached: 0 });
    second.end(encodeMsg({ type: "close" }));
    ok(center, "daemon", "stop");
    expect(rows()[0]).toMatchObject({ active: null, detached: null });
    ok(center, "daemon", "install");
    expect(rows()[0]).toMatchObject({ id, active: 0, detached: 0 });
  } finally { close(); }
}, 20000);

test("sync pins a legacy binding before the first ACP launch and never adopts a temporary host", () => {
  const { center, a, ok, run, close } = fixture();
  try {
    const config = join(a, ".config/cli-remote");
    mkdirSync(config, { recursive: true });
    const file = join(config, "machine.json");
    const legacy = { role: "worker", host: "box", lazy: true };
    writeFileSync(file, JSON.stringify(legacy));
    ok(a, "update", "--host", "other");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(legacy);
    ok(a, "update");
    const idFile = join(center, ".config/cli-remote/node-id");
    const centerId = readFileSync(idFile, "utf8").trim();
    expect(JSON.parse(ok(a, "status", "--json"))).toMatchObject({ host: legacy.host, centerId });
    writeFileSync(idFile, crypto.randomUUID());
    expect(run(a, "update").success).toBeFalse();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...legacy, centerId });
  } finally { close(); }
}, 15000);

test("aliases share a verified center and replacing it requires an explicit rebind", () => {
  const { center, a, ok, run, bind, close } = fixture();
  try {
    bind(a);
    const identity = () => JSON.parse(ok(a, "status", "--json"));
    const { centerId, workerId } = identity();
    const history = join(a, ".local/state/cli-remote/dsh", workspaceId("box", workerId, a, centerId));
    mkdirSync(history, { recursive: true });
    writeFileSync(join(history, "local.jsonl"), "{}\n");
    bind(a, "alias");
    expect(identity().centerId).toBe(centerId);
    expect(ok(a, "sessions", "--json")).toContain("local");
    writeFileSync(join(center, ".config/cli-remote/node-id"), crypto.randomUUID());
    expect(run(a, "cc").success).toBeFalse();
    expect(run(a, "update").success).toBeFalse();
    expect(identity().centerId).toBe(centerId);
    bind(a, "alias");
    expect(identity().centerId).not.toBe(centerId);
    expect(JSON.parse(ok(a, "sessions", "--json")).sessions).toEqual([]);
    expect(readFileSync(join(history, "local.jsonl"), "utf8")).toBe("{}\n");
  } finally { close(); }
}, 15000);

test("missing final SQLite row cannot turn into a successful exit on reattach", async () => {
  const { center, ok, close } = fixture();
  const root = join(center, ".cli-remote");
  const attach = (out: number) => {
    const socket = connect(join(root, "daemon.sock"));
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(encodeMsg({ type: "hello", replay: true, protocol: PROTOCOL, id: "lost", out,
      spawn: out ? undefined : { cwd: ".", argv: ["sh", "-c", "echo one; sleep .4; echo two"], env: {} } }));
    return { socket, next: async () => JSON.parse((await lines.next()).value!) };
  };
  try {
    ok(center, "daemon", "install");
    const first = attach(0);
    expect((await first.next()).type).toBe("ok");
    expect((await first.next()).type).toBe("replayed");
    expect((await first.next()).seq).toBe(1);
    first.socket.destroy();
    const db = new Database(join(root, "daemon.db"));
    try {
      const rows = db.query("SELECT seq FROM lines WHERE id = 'lost'");
      for (let n = 0; n < 100 && rows.all().length < 2; n++) await Bun.sleep(20);
      expect(rows.all().length).toBe(2);
      db.run("DELETE FROM lines WHERE id = 'lost' AND seq = 2");
    } finally { db.close(); }
    const second = attach(1);
    expect((await second.next()).type).toBe("ok");
    expect(await second.next()).toMatchObject({ type: "error", code: "gone" });
    second.socket.destroy();
  } finally { close(); }
}, 10000);
