import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Sessions } from "../src/sessions";
import { entry } from "./e2e/client";

test("offline import is scoped to worker ID, center and actual directory, including legacy entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  const state = join(dir, "state"), project = join(dir, "project"), other = join(dir, "other");
  const machine = crypto.randomUUID();
  try {
    for (const path of [project, other, join(dir, ".config/cli-remote")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(dir, ".config/cli-remote/node-id"), machine);
    const catalog = (cwd: string, ...extra: string[]) => {
      const result = Bun.spawnSync([...entry, "sessions", "--host", "primary", "--json", ...extra], {
        cwd, env: { HOME: dir, XDG_STATE_HOME: state, CLI_REMOTE_SSH: "/bin/false" },
      });
      expect(result.success).toBeTrue();
      expect(result.stdout.toString()).not.toContain("PRIVATE_REPLY");
      return JSON.parse(result.stdout.toString()).sessions.map((s: any) => s.sessionId).sort();
    };
    const own = new Sessions("dsh", "primary", project, machine, state);
    own.record("first", { created: "2025" });
    own.finish("first", "First conversation", "PRIVATE_REPLY");
    const legacy = new Sessions("grok", "primary", other, machine, state);
    legacy.record("old", { created: "2025" });
    rmSync(join(legacy.dir, ".project"));
    new Sessions("dsh", "another", project, machine, state).record("wronghost", {});
    new Sessions("dsh", "primary", project, crypto.randomUUID(), state).record("wrongworker", {});
    expect(catalog(project)).toEqual(["first"]);
    expect(catalog(project, "--all")).toEqual(["first"]);
    expect(catalog(other)).toEqual(["old"]);
    expect(catalog(project, "--all")).toEqual(["first", "old"]);
    expect(catalog(project, "--all", "--backend", "grok")).toEqual(["old"]);
    expect(readFileSync(join(own.dir, ".project"), "utf8")).toBe(project);
    renameSync(own.dir, join(dir, "old"));
    const foreign = new Sessions("dsh", "primary", project, crypto.randomUUID(), state);
    foreign.record("elsewhere", { created: "2025" });
    renameSync(foreign.dir, own.dir);
    expect(catalog(project, "--all")).toEqual(["old"]);
    renameSync(own.dir, foreign.dir);
    renameSync(join(dir, "old"), own.dir);
    writeFileSync(join(own.dir, ".project"), other);
    expect(catalog(other, "--all")).toEqual(["old"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
