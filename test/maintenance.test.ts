import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { orphan } from "../src/codex/orphans";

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
