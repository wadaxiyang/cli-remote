import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { orphan } from "../src/codex/orphans";
import { until } from "./e2e/transport";

const root = join(import.meta.dir, "..");
function setup() {
  const home = mkdtempSync(join(tmpdir(), "cli-maintenance-"));
  const tmp = join(home, "tmp");
  mkdirSync(tmp);
  const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: tmp };
  const exec = (args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", ...args],
    { env, cwd: root, stdin: "ignore" });
  const run = (...args: string[]) => exec(["src/main.ts", ...args]);
  return { home, exec, run, close: () => rmSync(home, { recursive: true, force: true }) };
}

test("UUID scopes all three backends and Claude remote paths, adopting local hostname history once", () => {
  const { home, exec, close } = setup();
  try {
    const config = join(home, ".config/cli-remote");
    mkdirSync(config, { recursive: true });
    const set = (id: string) => writeFileSync(join(config, "node-id"), id);
    const inspect = () => JSON.parse(exec(["-e", `
      import {workspaceState} from "./src/platform";
      import {hostDir} from "./src/claude/ssh";
      const paths = ["cc","codex","grok"].map(b => workspaceState(b, "box", process.cwd()));
      console.log(JSON.stringify([...paths, hostDir(process.cwd())]));
    `]).stdout.toString()) as string[];
    const old = createHash("sha256").update(JSON.stringify(["box", hostname(), root])).digest("hex");
    for (const backend of ["cc", "codex", "grok"]) {
      const path = join(home, ".local/state/cli-remote", backend, old);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "owned.jsonl"), "{}");
    }
    const a = randomUUID(), b = randomUUID();
    set(a);
    const first = inspect();
    expect(first[3]).toContain(a);
    set(b);
    const second = inspect();
    expect(second[3]).toContain(b);
    for (let i = 0; i < 3; i++) {
      expect(existsSync(join(first[i], "owned.jsonl"))).toBeTrue();
      expect(existsSync(join(second[i], "owned.jsonl"))).toBeFalse();
    }
    set(a);
    expect(inspect()).toEqual(first);
  } finally { close(); }
});

test("doctor fails offline, logs omit private data even in malformed records", () => {
  const { home, run, close } = setup();
  try {
    const result = run("doctor", "--json");
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ ok: false, role: "unconfigured" });
    const file = join(home, ".local/state/cli-remote/logs/events.jsonl");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const entry = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(entry) + "\n" + JSON.stringify({ ...entry, secret: "PRIVATE" }) + "\nPRIVATE\n");
    expect(run("update", "--from", "PRIVATE").success).toBeFalse();
    const log = run("logs", "--json").stdout.toString();
    expect(log).not.toContain("PRIVATE");
    expect(JSON.parse(log)).toMatchObject([{ event: "doctor", result: "failed" }, { event: "update", result: "failed" }]);
    expect(JSON.parse(run("logs", "--json", "--lines", "1").stdout.toString())).toHaveLength(1);
    expect(run("logs", "--lines", "-1").success).toBeFalse();
    expect(run("logs", "--lines", "2000").success).toBeFalse();
    expect(run("logs").stdout.toString()).not.toContain("PRIVATE");
  } finally { close(); }
});

test("cleanup previews before deleting and skips live endpoints, symlinks and sessions", () => {
  const { home, run, close } = setup();
  try {
    const data = join(home, ".local/share/cli-remote");
    const old = join(data, ".check-abc123"), recent = join(data, ".check-def456");
    const session = join(home, ".local/state/cli-remote/codex/x");
    for (const dir of [old, recent, session]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(session, "history.jsonl"), "keep");
    symlinkSync(session, join(data, ".check-abc999"));
    utimesSync(old, 1, 1);
    const endpoint = join(home, "tmp/cli-remote-exec-abcdef");
    mkdirSync(endpoint, { mode: 0o700 });
    writeFileSync(join(endpoint, "owner.json"), JSON.stringify({ pid: process.pid, start: "wrong", parent: 20 }));
    utimesSync(endpoint, 1, 1);
    expect(orphan(endpoint, false)).toBeUndefined();
    expect(JSON.parse(run("cleanup", "--json").stdout.toString()).items).toEqual(["staging .check-abc123"]);
    expect(existsSync(old)).toBeTrue();
    expect(run("cleanup", "--apply").success).toBeTrue();
    expect(existsSync(old)).toBeFalse();
    expect(existsSync(recent)).toBeTrue();
    expect(existsSync(endpoint)).toBeTrue();
    expect(readFileSync(join(session, "history.jsonl"), "utf8")).toBe("keep");
  } finally { close(); }
});

test("cleanup distinguishes a live Codex executor from the same executor after its owner crashes", async () => {
  const { home, run, close } = setup();
  const endpoint = mkdtempSync(join(home, "tmp/cli-remote-exec-"));
  const ready = join(home, "ready");
  // Endpoint and PID metadata are created only by the isolated owner below.
  // No model, client login or project commands are needed for an idle listener.
  const owner = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { writeFileSync } from "node:fs";
    import { trackExec } from "./src/codex/orphans";
    import { codexBinary } from "./src/distribution/runtime";
    const dir = process.env.ENDPOINT;
    const token = dir + "/token";
    writeFileSync(token, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"), { flag: "wx", mode: 0o600 });
    const proc = Bun.spawn([codexBinary(), "exec-server", "--listen", "ws://127.0.0.1:0",
      "--ws-auth", "capability-token", "--ws-token-file", token],
      { cwd: process.env.HOME, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    process.once("SIGTERM", () => proc.kill());
    trackExec(dir, proc.pid);
    let address = "";
    for await (const data of proc.stdout) {
      address += Buffer.from(data).toString();
      if (address.startsWith("ws://127.0.0.1:")) writeFileSync(process.env.HOME + "/ready", String(proc.pid));
    }
    await proc.exited;
  `], { cwd: root, env: { ENDPOINT: endpoint, HOME: home, CODEX_HOME: home, TMPDIR: join(home, "tmp"), PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "ignore", "ignore"] });
  try {
    await until("executor listener", () => existsSync(ready) && Number(readFileSync(ready, "utf8")) > 1);
    const pid = Number(readFileSync(ready, "utf8"));
    const metadata = JSON.parse(readFileSync(join(endpoint, "owner.json"), "utf8"));
    expect(metadata).toMatchObject({ pid, parent: owner.pid });
    utimesSync(endpoint, 1, 1);
    const clean = (...args: string[]) => JSON.parse(run("cleanup", "--json", ...args).stdout.toString()).items;
    expect(clean("--apply")).toBeEmpty();
    expect(existsSync("/proc/" + pid)).toBeTrue();
    owner.kill("SIGKILL");
    await owner.exited;
    const label = "orphan exec-server " + pid;
    await until("owner exited", () => orphan(endpoint, false) === label);
    expect(clean()).toEqual([label]);
    expect(existsSync("/proc/" + pid)).toBeTrue();
    expect(clean("--apply")).toEqual([label]);
    await until("executor stopped", () => !existsSync("/proc/" + pid));
    expect(clean("--apply")).toEqual(["abandoned endpoint"]);
    expect(existsSync(endpoint)).toBeFalse();
    expect(clean()).toBeEmpty();
  } finally {
    if (owner.exitCode === null && !owner.signalCode) owner.kill();
    await owner.exited;
    orphan(endpoint, true);
    close();
  }
}, 15000);

test("connection stream follows the exact worker, center and project, and forgets an exited process", async () => {
  const { home, run, close } = setup();
  const env = { HOME: home, PATH: "/usr/bin:/bin", PASEO_AGENT_ID: "agent-test", PASEO_WORKSPACE_ID: "ws-test" };
  const base = [process.execPath, "--no-env-file"];
  const watcher = Bun.spawn([...base, "src/main.ts", "connections", "--json", "--host", "box", "--watch"], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  const rows: any[][] = [];
  const reading = (async () => {
    let pending = "";
    for await (const chunk of watcher.stdout) {
      const lines = (pending + Buffer.from(chunk).toString()).split("\n");
      pending = lines.pop()!;
      for (const line of lines) rows.push(JSON.parse(line).connections);
    }
  })();
  const wait = async (predicate: () => boolean) => {
    for (let i = 0; i < 100 && !predicate(); i++) await Bun.sleep(20);
    expect(predicate()).toBeTrue();
  };
  let owner;
  try {
    await wait(() => rows.length === 1);
    expect(rows[0]).toEqual([]);
    owner = Bun.spawn([...base, "-e", `
      import { beginConnection, linkState, linkMetrics } from "./src/connections";
      beginConnection("cc", "box", true);
      linkState("connected");
      for await (const input of console) {
        if (input === "done") break;
        linkMetrics({ activity: "approval", pendingInputs: 1, replayBytes: 234, lingerMs: 1800000, reloadPending: true });
        linkState(input, input === "reconnecting" ? 2 : 0, "ssh");
      }
    `], { cwd: root, env, stdin: "pipe", stdout: "ignore", stderr: "inherit" });
    await wait(() => rows.at(-1)?.[0]?.state === "connected");
    expect(rows.at(-1)?.[0]).toMatchObject({ agentId: "agent-test", workspaceId: "ws-test", host: "box" });
    expect(JSON.stringify(rows)).not.toContain(root);
    expect(JSON.parse(run("connections", "--host", "other", "--json").stdout.toString()).connections).toEqual([]);
    const machine = join(home, ".config/cli-remote/node-id"), old = readFileSync(machine);
    writeFileSync(machine, randomUUID());
    expect(JSON.parse(run("connections", "--json").stdout.toString()).connections).toEqual([]);
    writeFileSync(machine, old);
    owner.stdin.write("reconnecting\n");
    await wait(() => rows.at(-1)?.[0]?.attempts === 2);
    expect(rows.at(-1)?.[0]).toMatchObject({ reason: "ssh", reconnectSince: expect.any(Number),
      activity: "approval", pendingInputs: 1, replayBytes: 234, lingerMs: 1800000, reloadPending: true });
    owner.stdin.write("connected\n");
    await wait(() => rows.at(-1)?.[0]?.reconnects === 1);
    expect(rows.at(-1)?.[0]?.reason).toBeUndefined();
    expect(rows.at(-1)?.[0]?.reconnectSince).toBeUndefined();
    owner.stdin.write("done\n");
    owner.stdin.end();
    await owner.exited;
    await wait(() => rows.at(-1)?.length === 0);
  } finally {
    owner?.kill();
    watcher.kill();
    await watcher.exited;
    await reading;
    close();
  }
}, 15000);

test("failed transports stay visible briefly, with no record for catalog lookups or other projects", () => {
  const { home, exec, run, close } = setup();
  try {
    const snapshot = () => JSON.parse(run("connections", "--json").stdout.toString()).connections;
    const startup = 'import { beginConnection, linkState } from "./src/connections";';
    expect(exec(["-e", startup + `
      process.env.CLI_REMOTE_TRACK = "off";
      beginConnection("grok", "box", true);
      linkState("failed");
    `]).success).toBeTrue();
    expect(snapshot()).toEqual([]);
    expect(exec(["-e", startup + `
      beginConnection("grok", "box", true);
      linkState("connected");
      linkState("reconnecting", 3);
      linkState("closed");
    `]).success).toBeTrue();
    const rows = snapshot();
    expect(rows).toMatchObject([{ state: "failed", attempts: 3, backend: "grok" }]);
    const outside = Bun.spawnSync([process.execPath, "--no-env-file", join(root, "src/main.ts"), "connections", "--json"],
      { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
    expect(JSON.parse(outside.stdout.toString()).connections).toEqual([]);
    const path = join(home, ".local/state/cli-remote/connections", rows[0].id + ".json");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const data = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...data, changed: Date.now() - 301_000 }));
    expect(snapshot()).toEqual([]);
    expect(existsSync(path)).toBeFalse();
  } finally { close(); }
});

test("legacy Codex indexes require both identities, exact paths and stable local evidence", () => {
  const { home, exec, close } = setup();
  try {
    const check = exec(["test/e2e/codex-legacy.ts", home]);
    expect(check.exitCode, check.stderr.toString().slice(0, 900)).toBe(0);
  } finally { close(); }
});
