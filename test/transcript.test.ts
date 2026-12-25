import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sessions } from "../src/sessions";
import { transcriptOwner } from "../src/transcript";
import { mirror, projectKey, projectsDir } from "../src/claude/sessions";

function shortWrite(root: string, backend: "dsh" | "codex") {
  const child = Bun.spawnSync(["/bin/bash", "-c", 'trap "" XFSZ; ulimit -f 1 || exit 1; exec "$@"', "transcript",
    process.execPath, "--no-env-file", "-e", `
      import { Sessions } from "./src/sessions";
      const root = process.env.HOME, backend = process.env.BACKEND;
      const session = new Sessions(backend, "test", root, "worker", root);
      try {
        const large = "a".repeat(4096);
        if (backend === "codex") session.record("one", {type:"thread", id:"one", cwd:large}, true);
        else session.finish("one", "question", large);
      } catch (e) { console.log(e.code); }
    `], { env: { HOME: root, TMPDIR: root, BACKEND: backend, PATH: process.env.PATH } });
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe("EFBIG");
}

test("a short Codex thread reservation cannot grant ownership or block a complete reservation", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-header-"));
  try {
    const s = new Sessions("codex", "test", root, "worker", root);
    shortWrite(root, "codex");
    expect(s.owns("one")).toBeFalse();
    expect(existsSync(join(s.dir, "one.jsonl"))).toBeFalse();
    const header = { type: "thread", id: "one", cwd: root };
    s.record("one", header, true);
    expect(() => s.record("one", header, true)).toThrow();
    expect(readFileSync(join(s.dir, "one.jsonl"), "utf8")).toBe(
      JSON.stringify({ ...header, owner: transcriptOwner("codex", s.dir, "one") }) + "\n");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("DSH restores turns before and after a short append without replaying the failed turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-turn-"));
  try {
    const s = new Sessions("dsh", "test", root, "worker", root);
    s.create("one", "manual");
    s.finish("one", "first", "ok");
    shortWrite(root, "dsh");
    s.finish("one", "next", "received");
    const text = [];
    for await (const chunk of s.history("one")) text.push(chunk.content.text);
    expect(text).toEqual(["first", "ok", "next", "received"]);
    expect(s.metadata("one").mode).toBe("manual");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Claude mirror batches start on their own line after an interrupted writer", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-mirror-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = root;
    const key = { projectKey: projectKey(process.cwd()), sessionId: crypto.randomUUID() };
    await mirror.append(key, [{ type: "system" }]);
    const path = join(projectsDir(), key.projectKey, key.sessionId + ".jsonl");
    const prefix = readFileSync(path, "utf8") + '{"type":"part';
    writeFileSync(path, prefix);
    await mirror.append(key, [{ type: "system" }, { type: "system" }]);
    expect(readFileSync(path, "utf8")).toBe(prefix + '\n{"type":"system"}\n{"type":"system"}\n');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
