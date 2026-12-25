import { interruptWriter } from "./sqlite-holder";
import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summaries } from "../src/history";
import { Sessions } from "../src/sessions";
import { workspaceState } from "../src/platform";

test("a worker state directory cannot alias another worker's workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-scopes-"));
  try {
    for (const backend of ["codex", "cc", "grok", "dsh"] as const) {
      const scope = (worker: string) => workspaceState(backend, "center", root, worker, root);
      const own = scope("a"), other = scope("b");
      rmSync(own, { recursive: true });
      symlinkSync(other, own);
      expect(() => scope("a")).toThrow();
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("linked transcripts cannot import another session or receive its tool events", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-transcripts-"));
  try {
    const own = new Sessions("codex", "center", root, "a", root);
    const other = new Sessions("codex", "center", root, "b", root);
    other.record("thread", { id: "thread" });
    const file = join(other.dir, "thread.jsonl");
    const before = readFileSync(file, "utf8");
    for (const link of [symlinkSync, linkSync]) {
      const local = join(own.dir, "thread.jsonl");
      link(file, local);
      expect(own.ids()).toBeEmpty();
      expect(own.owns("thread")).toBeFalse();
      expect(summaries("codex", own.dir, root)).toBeEmpty();
      expect(() => own.record("thread", { id: "later" })).toThrow();
      expect(readFileSync(file, "utf8")).toBe(before);
      rmSync(local);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a linked metadata directory cannot supply another worker's permissions or title", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-settings-"));
  try {
    const own = new Sessions("dsh", "center", root, "a", root);
    const other = new Sessions("dsh", "center", root, "b", root);
    own.record("shared", { created: "2025-01-01" });
    other.record("shared", { created: "2025-01-01" });
    other.saveMetadata("shared", { mode: "accept-edits" });
    other.finish("shared", "unrelated", undefined);
    const meta = join(own.dir, "meta");
    symlinkSync(join(other.dir, "meta"), meta);
    expect(() => own.metadata("shared")).toThrow();
    expect(() => own.saveMetadata("shared", { mode: "manual" })).toThrow();
    expect(other.metadata("shared").mode).toBe("accept-edits");
    expect(summaries("dsh", own.dir, root)[0]?.title).not.toBe("unrelated");
    rmSync(meta);
    mkdirSync(meta);
    const settings = join(meta, "shared.json");
    symlinkSync(join(other.dir, "meta/shared.json"), settings);
    expect(() => own.metadata("shared")).toThrow();
    rmSync(settings);
    writeFileSync(settings, '{"mode":');
    expect(() => own.metadata("shared")).toThrow();
    rmSync(settings);
    expect(own.metadata("shared")).toEqual({});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("new session permissions stay paired with the original record across partial state loss", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-permissions-"));
  try {
    const own = new Sessions("dsh", "center", root, "a", root);
    const other = new Sessions("dsh", "center", root, "b", root);
    own.create("shared", "manual");
    other.create("shared", "accept-edits");
    other.finish("shared", "unrelated", undefined);
    const file = join(own.dir, "meta/shared.json");
    const original = readFileSync(file, "utf8");
    writeFileSync(file, readFileSync(join(other.dir, "meta/shared.json")));
    expect(() => own.metadata("shared")).toThrow();
    expect(summaries("dsh", own.dir, root)[0]?.title).not.toBe("unrelated");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(original), mode: undefined }));
    expect(() => own.metadata("shared")).toThrow();
    rmSync(file);
    expect(() => own.metadata("shared")).toThrow();
    writeFileSync(file, original);
    own.finish("shared", "unchanged", undefined);
    expect(own.metadata("shared")).toMatchObject({ mode: "manual", title: "unchanged" });
    own.record("old", { created: "2025-01-01" });
    expect(own.metadata("old")).toEqual({});
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing creation row cannot masquerade as a session predating permission files", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-permission-head-"));
  try {
    for (const backend of ["grok", "dsh"] as const) {
      const sessions = new Sessions(backend, "center", root, "a", root);
      for (const [i, row] of [{}, { updatedAt: "2026-01-01" }, { created: 0 }, { created: "" }, { created: "incomplete" }].entries()) {
        const id = "corrupt" + i;
        sessions.record(id, row);
        expect(() => sessions.metadata(id)).toThrow("invalid session permission record");
      }
      sessions.record("legacy", { created: new Date().toISOString() });
      expect(sessions.metadata("legacy")).toEqual({});
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a live workspace cannot switch to an adjacent worker directory after startup", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-moved-"));
  try {
    for (const backend of ["codex", "grok", "dsh"] as const) {
      const own = new Sessions(backend, "center", root, "a", root);
      const other = new Sessions(backend, "center", root, "b", root);
      if (backend === "codex") other.record("thread", { id: "thread" });
      else other.create("thread", "manual");
      rmSync(own.dir, { recursive: true });
      symlinkSync(other.dir, own.dir);
      expect(own.owns("thread")).toBeFalse();
      expect(own.ids()).toBeEmpty();
      expect(summaries(backend, own.dir, root)).toBeEmpty();
      expect(() => own.record("thread", { id: "later" })).toThrow();
      if (backend !== "codex") expect(() => own.create("new", "manual")).toThrow();
      expect(other.ids()).toEqual(["thread"]);
      expect(readFileSync(join(other.dir, "thread.jsonl"), "utf8")).not.toContain("later");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of ["grok", "dsh"] as const) {
  test(backend + " a turn finishing after another client switched to manual cannot restore its old permission mode", () => {
    const root = mkdtempSync(join(tmpdir(), "cr-mode-race-"));
    try {
      const second = new Sessions(backend, "center", root, "worker", root);
      // Pause exactly between appending the turn and updating its index.
      // The second client has already acknowledged the user's new setting.
      class Completing extends Sessions {
        override record(id: string, entry: object) {
          super.record(id, entry);
          second.saveMetadata(id, { mode: "manual" });
          expect(second.metadata(id).mode).toBe("manual");
        }
      }
      const first = new Completing(backend, "center", root, "worker", root);
      first.create("turn", "accept-edits");
      first.finish("turn", "expected title", backend === "dsh" ? "reply" : undefined, "instructions", "client");
      const reopened = new Sessions(backend, "center", root, "worker", root);
      expect(reopened.metadata("turn")).toMatchObject({ mode: "manual", title: "expected title",
        instructionHash: "instructions", clientPromptHash: "client" });
      expect(summaries(backend, first.dir, root)[0]?.title).toBe("expected title");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("an interrupted metadata writer releases its lock without changing a session's permissions", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-write-stop-"));
  try {
    const a = new Sessions("dsh", "center", root, "a", root);
    const b = new Sessions("dsh", "center", root, "b", root);
    for (const worker of [a, b]) worker.create("same", "manual");
    const lock = join(a.dir, ".metadata.lock");
    await interruptWriter(root, lock, () => {
      expect(() => a.saveMetadata("same", { mode: "accept-edits" })).toThrow();
      expect(a.metadata("same").mode).toBe("manual");
      b.finish("same", "separate", undefined);
      expect(b.metadata("same")).toMatchObject({ mode: "manual", title: "separate" });
    });
    a.finish("same", "recovered", undefined);
    expect(a.metadata("same")).toMatchObject({ mode: "manual", title: "recovered" });
    for (const link of [linkSync, symlinkSync]) {
      rmSync(lock);
      link(join(b.dir, ".metadata.lock"), lock);
      expect(() => a.saveMetadata("same", { mode: "accept-edits" })).toThrow("invalid session metadata lock");
      expect(a.metadata("same").mode).toBe("manual");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("completion cannot append visible text after the permission binding was damaged", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-mode-missing-"));
  try {
    const worker = new Sessions("dsh", "center", root, "worker", root);
    worker.create("turn", "manual");
    const file = join(worker.dir, "turn.jsonl");
    const before = readFileSync(file, "utf8");
    rmSync(join(worker.dir, "meta/turn.json"));
    expect(() => worker.finish("turn", "test", "reply")).toThrow("invalid session permission record");
    expect(readFileSync(file, "utf8")).toBe(before);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a legacy permission marker cannot be redirected, truncated or reused by a different workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-old-binding-"));
  try {
    const a = new Sessions("grok", "center", root, "one", root);
    const b = new Sessions("grok", "center", root, "two", root);
    for (const s of [a, b]) s.record("same", { created: new Date().toISOString() });
    a.saveMetadata("same", { mode: "manual" });
    b.saveMetadata("same", { mode: "accept-edits" });
    const marker = join(a.dir, "same.permission"), foreign = join(b.dir, "same.permission");
    const original = readFileSync(marker);
    a.finish("same", "title", undefined);
    expect(readFileSync(marker)).toEqual(original);
    writeFileSync(marker, readFileSync(foreign));
    expect(() => a.metadata("same")).toThrow();
    writeFileSync(marker, "");
    expect(() => a.saveMetadata("same", { mode: "auto" })).toThrow();
    rmSync(marker);
    expect(() => a.metadata("same")).toThrow();
    symlinkSync(foreign, marker);
    expect(() => a.metadata("same")).toThrow();
    rmSync(marker);
    writeFileSync(marker, original);
    expect(a.metadata("same")).toMatchObject({ mode: "manual", title: "title" });
    expect(b.metadata("same").mode).toBe("accept-edits");
    rmSync(join(a.dir, "same.jsonl"));
    rmSync(join(a.dir, "meta/same.json"));
    expect(() => a.create("same", "auto")).toThrow();
    expect(a.owns("same")).toBeFalse();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of ["cc", "codex", "grok", "dsh"] as const) {
  test(backend + " rejects an intact state directory moved from another worker with the same project path", () => {
    const root = mkdtempSync(join(tmpdir(), "cr-moved-"));
    try {
      const scope = (worker: string) => workspaceState(backend, "center", root, worker, root);
      const local = scope("here"), foreign = scope("there");
      renameSync(local, join(root, "old"));
      renameSync(foreign, local);
      expect(() => scope("here")).toThrow(/workspace/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("a running session cannot adopt a replacement directory or append to its transcript", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-live-state-"));
  try {
    const a = new Sessions("dsh", "center", root, "a", root);
    const b = new Sessions("dsh", "center", root, "b", root);
    for (const s of [a, b]) s.create("shared", s === a ? "manual" : "accept-edits");
    const file = join(a.dir, "shared.jsonl"), original = readFileSync(join(b.dir, "shared.jsonl"));
    renameSync(a.dir, join(root, "old"));
    renameSync(b.dir, a.dir);
    expect(a.owns("shared")).toBeFalse();
    expect(a.ids()).toEqual([]);
    expect(a.metadata("shared").mode).toBeUndefined();
    expect(() => a.record("shared", { updatedAt: "later" })).toThrow();
    expect(() => a.saveMetadata("shared", { mode: "auto" })).toThrow();
    expect(readFileSync(file)).toEqual(original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const backend of ["codex", "grok", "dsh"] as const) {
  test(backend + " rejects an intact session and settings moved into another worker's directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "cr-swapped-row-"));
    try {
      const own = new Sessions(backend, "center", root, "a", root);
      const other = new Sessions(backend, "center", root, "b", root);
      for (const s of [own, other]) {
        if (backend === "codex") s.record("shared", { type: "thread", id: "shared", cwd: root }, true);
        else s.create("shared", "manual");
      }
      if (backend === "codex") other.record("shared", { type: "userMessage", text: "other" });
      else other.finish("shared", "other", "reply");
      const file = join(own.dir, "shared.jsonl");
      renameSync(join(other.dir, "shared.jsonl"), file);
      if (backend !== "codex") renameSync(join(other.dir, "meta/shared.json"), join(own.dir, "meta/shared.json"));
      const original = readFileSync(file);
      const fresh = new Sessions(backend, "center", root, "a", root);
      for (const s of [own, fresh]) {
        expect(s.owns("shared")).toBeFalse();
        expect(s.ids()).toEqual([]);
        expect(summaries(backend, s.dir, root)).toEqual([]);
        expect((await s.history("shared").next()).done).toBeTrue();
        expect(() => s.record("shared", { updatedAt: "later" })).toThrow();
        expect(() => s.saveMetadata("shared", { mode: "auto" })).toThrow();
      }
      expect(readFileSync(file)).toEqual(original);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("old Codex headers must still match the requested thread and directory", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-header-"));
  try {
    const s = new Sessions("codex", "center", root, "a", root);
    const header = { type: "thread", id: "id", cwd: root };
    const file = join(s.dir, "id.jsonl");
    for (const line of ['{"type":"thread"', JSON.stringify({ ...header, id: "another" }),
      JSON.stringify({ ...header, cwd: "/" }), JSON.stringify({ type: "agentMessage", text: "reply" })]) {
      writeFileSync(file, line + "\n");
      expect(s.owns("id")).toBeFalse();
      expect(summaries("codex", s.dir, root)).toEqual([]);
    }
    writeFileSync(file, JSON.stringify(header) + "\n");
    expect(s.owns("id")).toBeTrue();
    expect(summaries("codex", s.dir, root)).toHaveLength(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reject a wrong, symlinked or hard-linked project marker even at the expected directory name", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-state-project-"));
  try {
    const project = join(root, "a"), other = join(root, "b");
    mkdirSync(project);
    mkdirSync(other);
    const sessions = () => new Sessions("grok", "center", project, "a", root);
    const s = sessions();
    s.create("owned", "manual");
    const path = join(s.dir, ".project");
    writeFileSync(path, other);
    expect(s.owns("owned")).toBeFalse();
    expect(sessions).toThrow(/workspace/);
    const otherMarker = join(root, "another-marker");
    writeFileSync(otherMarker, project);
    for (const link of [symlinkSync, linkSync]) {
      rmSync(path);
      link(otherMarker, path);
      expect(s.owns("owned")).toBeFalse();
      expect(sessions).toThrow(/workspace/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a client with an open workspace cannot follow a replaced project directory", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-replaced-project-"));
  try {
    const project = join(root, "work"), replacement = join(root, "other");
    mkdirSync(project);
    mkdirSync(replacement);
    const sessions = new Sessions("grok", "center", project, "worker", root);
    sessions.create("session", "accept-edits");
    renameSync(project, join(root, "previous"));
    symlinkSync(replacement, project);
    expect(sessions.owns("session")).toBeFalse();
    rmSync(project);
    mkdirSync(project);
    expect(sessions.owns("session")).toBeFalse();
    expect(() => sessions.finish("session", "unsent", undefined)).toThrow();
    rmSync(project, { recursive: true });
    renameSync(join(root, "previous"), project);
    expect(sessions.owns("session")).toBeTrue();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
