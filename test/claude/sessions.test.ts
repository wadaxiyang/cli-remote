import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceState } from "../../src/platform";
import { localTranscript, mirror, projectKey, projectsDir } from "../../src/claude/sessions";
import { uploadTranscript } from "../../src/claude/ssh";

test("Claude rechecks a previously located mirror before starting the upload transport", async () => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  const root = mkdtempSync(join(tmpdir(), "cr-send-"));
  try {
    process.env.CLAUDE_CONFIG_DIR = join(root, "config");
    const id = crypto.randomUUID(), name = id + ".jsonl", cwd = process.cwd();
    const dir = join(projectsDir(), projectKey(cwd)), other = join(root, "other"), dest = join(root, "received");
    mkdirSync(dir, { recursive: true });
    mkdirSync(other);
    writeFileSync(join(dir, name), "original\n");
    writeFileSync(join(other, name), "unrelated\n");
    const source = localTranscript(id, cwd)!;
    const send = () => uploadTranscript(["/bin/sh", "-c", 'cat > "$0"', dest], id, cwd, source);
    renameSync(dir, dir + "-saved");
    symlinkSync(other, dir);
    await expect(send()).rejects.toThrow();
    expect(existsSync(dest)).toBeFalse();
    rmSync(dir);
    mkdirSync(dir);
    linkSync(join(other, name), source);
    await expect(send()).rejects.toThrow();
    expect(existsSync(dest)).toBeFalse();
    rmSync(dir, { recursive: true });
    renameSync(dir + "-saved", dir);
    await send();
    expect(readFileSync(dest, "utf8")).toBe("original\n");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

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

test("Claude refuses to import or append to an intact mirror moved from another worker", async () => {
  const original = process.env.CLAUDE_CONFIG_DIR, center = process.env.CLI_REMOTE_CENTER_ID;
  const root = mkdtempSync(join(tmpdir(), "cr-cc-scope-"));
  try {
    process.env.CLI_REMOTE_CENTER_ID = crypto.randomUUID();
    const scope = (worker: string) => workspaceState("cc", "primary", process.cwd(), worker, root);
    const a = scope("a"), b = scope("b");
    process.env.CLAUDE_CONFIG_DIR = b;
    const key = { projectKey: projectKey(process.cwd()), sessionId: crypto.randomUUID() };
    await mirror.append(key, [{ type: "system" }]);
    expect(localTranscript(key.sessionId, process.cwd())).toBeDefined();
    renameSync(a, join(root, "old"));
    renameSync(b, a);
    process.env.CLAUDE_CONFIG_DIR = a;
    expect(localTranscript(key.sessionId, process.cwd())).toBeUndefined();
    await expect(mirror.append(key, [{ type: "system" }])).rejects.toThrow();
    expect(readFileSync(join(projectsDir(), key.projectKey, key.sessionId + ".jsonl"), "utf8")).toBe('{"type":"system"}\n');
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = original;
    if (center === undefined) delete process.env.CLI_REMOTE_CENTER_ID;
    else process.env.CLI_REMOTE_CENTER_ID = center;
    rmSync(root, { recursive: true, force: true });
  }
});
