import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { instructionCheck, projectInstructions } from "../src/instructions";

function fixture() {
  const user = mkdtempSync(join(tmpdir(), "worker-instructions-"));
  const root = join(user, "worktree");
  const cwd = join(root, "src", "app");
  mkdirSync(cwd, { recursive: true });
  const put = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text);
  return { user, root, cwd, put, close: () => rmSync(user, { recursive: true, force: true }) };
}

test("AGENTS follows the closest worktree, then overrides per directory without scanning other paths", () => {
  const { user, root, cwd, put, close } = fixture();
  try {
    mkdirSync(join(user, ".git"));
    put(user, "AGENTS.md", "outer-repo");
    put(root, ".git", "gitdir: elsewhere");
    put(root, "AGENTS.md", "root-rule");
    put(join(root, "src"), "AGENTS.md", "ordinary-rule");
    put(join(root, "src"), "AGENTS.override.md", "special-rule");
    put(cwd, "AGENTS.md", "app-rule");
    put(cwd, "AGENTS.override.md", " \n");
    const { common, claude, sources } = projectInstructions(cwd);
    expect(common).toMatch(/root-rule.*special-rule.*app-rule/s);
    expect(common).not.toContain("outer-repo");
    expect(common).not.toContain("ordinary-rule");
    expect(claude).toBe("");
    expect(sources).toHaveLength(3);
    expect(projectInstructions(root).common).not.toContain("app-rule");
  } finally { close(); }
});

test("outside Git only the working directory contributes AGENTS, including for Claude", () => {
  const { root, cwd, put, close, user } = fixture();
  try {
    put(root, "AGENTS.md", "unrelated");
    expect(projectInstructions(cwd, true, user).common).toBe("");
    put(cwd, "AGENTS.md", "working rule");
    const { common } = projectInstructions(cwd, true, user);
    expect(common).toContain("working rule");
    expect(common).not.toContain("unrelated");
  } finally { close(); }
});

test("Claude supplements common instructions without resending copies, links or Markdown imports", () => {
  const { root, cwd, put, close, user } = fixture();
  try {
    mkdirSync(join(root, ".git"));
    mkdirSync(join(user, ".claude"));
    mkdirSync(join(root, ".claude"));
    put(user, ".claude/CLAUDE.md", "personal rule");
    put(root, "AGENTS.md", "first rule\r\nsecond rule\r\n");
    symlinkSync("AGENTS.md", join(root, "CLAUDE.md"));
    put(root, ".claude/CLAUDE.md", "@../AGENTS.md\n\nclaude folder");
    put(cwd, "CLAUDE.md", "first rule\nsecond rule\n\nclaude only");
    put(cwd, "CLAUDE.local.md", "local rule");
    const { common, claude, sources } = projectInstructions(cwd, true, user);
    expect(common).toContain("first rule\nsecond rule");
    expect(claude).not.toContain("first rule");
    expect(claude).not.toContain("@../AGENTS.md");
    expect(claude).toMatch(/personal rule.*claude folder.*claude only.*local rule/s);
    expect(sources.some(s => s.status === "duplicate")).toBeTrue();
    expect(projectInstructions(cwd).claude).toBe("");
  } finally { close(); }
});

test("Claude-only projects still load, and copied paragraphs do not erase Markdown examples", () => {
  const { cwd, put, close, user } = fixture();
  try {
    put(cwd, "CLAUDE.md", "shared rule\n\nClaude only\n\n```md\n@AGENTS.md\n```");
    const original = projectInstructions(cwd, true, user);
    expect(original.common).toBe("");
    expect(original.claude).toContain("shared rule");
    put(cwd, "AGENTS.md", "general rule\n\nshared rule");
    const { common, claude } = projectInstructions(cwd, true, user);
    expect(common).toContain("shared rule");
    expect(claude).not.toContain("shared rule");
    expect(claude).toContain("Claude only\n\n```md\n@AGENTS.md\n```");
  } finally { close(); }
});

test("the common budget spans directories, protects UTF-8 and reports truncation without leaking text", () => {
  const { root, cwd, put, close } = fixture();
  try {
    mkdirSync(join(root, ".git"));
    put(root, "AGENTS.md", "x".repeat(32764));
    put(cwd, "AGENTS.md", "中文private");
    const { common } = projectInstructions(cwd);
    expect(common.endsWith("中")).toBeTrue();
    expect(common).not.toContain("�");
    const check = instructionCheck(cwd, "dsh");
    expect(check.result).toBe("warn");
    expect(check.detail).toContain("truncated");
    expect(check.detail).not.toContain("private");
  } finally { close(); }
});

test("worker instructions skip out-of-tree links and accept in-project links", () => {
  const { root, cwd, put, close, user } = fixture();
  try {
    mkdirSync(join(root, ".git"));
    put(user, "secret", "NOT_A_RULE");
    symlinkSync(join(user, "secret"), join(root, "AGENTS.md"));
    put(root, "project.md", "inside rule");
    symlinkSync("../../project.md", join(cwd, "AGENTS.md"));
    const { common } = projectInstructions(cwd);
    expect(common).toContain("inside rule");
    expect(common).not.toContain("NOT_A_RULE");
    expect(instructionCheck(cwd, "grok").result).toBe("warn");
  } finally { close(); }
});

test("worker doctor JSON reports discovery offline and never includes document text", () => {
  const { user, cwd, put, close } = fixture();
  try {
    put(cwd, "AGENTS.md", "PRIVATE RULE");
    put(cwd, "CLAUDE.md", "PRIVATE CLAUDE");
    const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"),
      "doctor", "--host", "offline", "--json"], { cwd, env: { HOME: user, PATH: "/usr/bin:/bin", CLI_REMOTE_SSH: "/bin/false" } });
    const json = result.stdout.toString();
    expect(json).not.toContain("PRIVATE");
    const checks = JSON.parse(json).checks.filter((c: any) => c.name.endsWith(" instructions"));
    expect(checks).toHaveLength(4);
    for (const { name, detail } of checks) {
      expect(detail).toContain("AGENTS.md");
      expect(detail.includes("CLAUDE.md")).toBe(name === "cc instructions");
      expect(detail.includes("native discovery")).toBe(name === "codex instructions");
    }
  } finally { close(); }
});
