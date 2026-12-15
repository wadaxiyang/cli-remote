import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { automatic, workerMode } from "../src/worker-acp/permissions";

test("rules apply only to worker tools in scope, leaving external servers and unknown paths for approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-rules-"));
  const cwd = join(dir, "project");
  try {
    mkdirSync(cwd);
    writeFileSync(join(cwd, "readme"), "");
    writeFileSync(join(dir, "secret"), "");
    symlinkSync(dir, join(cwd, "out"));
    linkSync(join(dir, "secret"), join(cwd, "alias"));
    const allow = (tool: string, args: object) => automatic("auto", cwd, "worker__" + tool, args, "worker");
    expect(allow("Read", { file_path: "readme" })).toBeTrue();
    expect(allow("Write", { file_path: "new/hello.txt" })).toBeTrue();
    for (const file_path of ["../secret", "out/secret", "alias", ".git/config", ".env", "~/secret", "out/../file", "/etc/passwd"]) {
      expect(allow("Write", { file_path })).toBeFalse();
    }
    expect(allow("Glob", { pattern: "../*" })).toBeFalse();
    expect(allow("Grep", { pattern: "readme", path: ".." })).toBeFalse();
    expect(allow("Bash", { command: "pwd" })).toBeTrue();
    expect(allow("Bash", { command: "pwd && whoami" })).toBeFalse();
    expect(automatic("accept-edits", cwd, "worker__Bash", { command: "pwd" }, "worker")).toBeFalse();
    expect(automatic("auto", cwd, "worker__Read", { file_path: "readme" }, "dsh")).toBeFalse();
    expect(automatic("auto", cwd, "worker__Read", { file_path: "readme" }, "grok")).toBeFalse();
    expect(automatic("auto", cwd, "worker__Bash", { command: "pwd" }, "grok")).toBeFalse();
    expect(automatic("manual", cwd, "worker__Read", { file_path: "readme" }, "worker")).toBeFalse();
    expect(automatic("auto", cwd, "worker_extra__Read", { file_path: "readme" }, "worker")).toBeFalse();
    expect(automatic("full-access", cwd, "worker_extra__Read", {}, "worker")).toBeTrue();
    expect(() => workerMode("bad")).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
