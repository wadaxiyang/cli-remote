import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localTranscript, mirror, projectKey, projectsDir } from "../../src/claude/sessions";

for (const operation of ["load", "append"]) test("Claude mirrors cannot " + operation + " a linked session outside their workspace", async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const root = mkdtempSync(join(tmpdir(), "cr-mirror-"));
  try {
    process.env.CLAUDE_CONFIG_DIR = join(root, "config");
    const sessionId = crypto.randomUUID();
    const key = { projectKey: projectKey(process.cwd()), sessionId };
    const dir = join(projectsDir(), key.projectKey), other = join(root, "other");
    mkdirSync(dir, { recursive: true });
    mkdirSync(other);
    const name = sessionId + ".jsonl", target = join(other, name);
    writeFileSync(target, "original\n");
    const linked = async () => {
      if (operation === "load") expect(localTranscript(sessionId, process.cwd())).toBeUndefined();
      else await expect(mirror.append(key, [{ type: "system" }])).rejects.toThrow();
      expect(readFileSync(target, "utf8")).toBe("original\n");
    };
    symlinkSync(target, join(dir, name));
    await linked();
    rmSync(dir, { recursive: true });
    symlinkSync(other, dir);
    await linked();
    rmSync(dir);
    await mirror.append(key, [{ type: "system" }]);
    expect(localTranscript(sessionId, process.cwd())).toBe(join(dir, name));
    await mirror.append({ ...key, subpath: "subagents/one" }, [{ type: "system" }]);
    expect(readFileSync(join(dir, sessionId, "subagents/one.jsonl"), "utf8")).toBe('{"type":"system"}\n');
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude never imports a mirror if the workspace directory is replaced by a link", async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const root = mkdtempSync(join(tmpdir(), "cr-moved-cc-"));
  try {
    const config = join(root, "config");
    process.env.CLAUDE_CONFIG_DIR = config;
    const key = { projectKey: projectKey(process.cwd()), sessionId: crypto.randomUUID() };
    const dir = join(root, "other", "projects", key.projectKey);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, key.sessionId + ".jsonl");
    writeFileSync(target, "other\n");
    symlinkSync(join(root, "other"), config);
    expect(localTranscript(key.sessionId, process.cwd())).toBeUndefined();
    await expect(mirror.append(key, [{ type: "system" }])).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("other\n");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
