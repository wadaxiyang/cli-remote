import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rewriter } from "../../src/claude/proxy";
import { type ToolStash, workspace, write } from "../../src/claude/tools";
import { interruptWriter } from "../sqlite-holder";
import { until } from "../e2e/transport";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cr-grant-"));
  const cwd = join(root, "project"), other = join(root, "other"), target = join(other, "file");
  mkdirSync(cwd);
  mkdirSync(other);
  writeFileSync(target, "untouched");
  const stash: ToolStash = new Map();
  const query = rewriter({ cwd, hostDir: "host", mode: "acceptEdits" }, stash);
  const tool = write(workspace(cwd, root), stash);
  const ask = (id: string, file_path: string) => query.outbound(JSON.stringify({
    type: "control_request", request_id: id, request: {
      subtype: "can_use_tool", tool_use_id: id, tool_name: "mcp__cc__Write", input: { file_path, content: "new" },
    },
  }), () => {});
  const call = (id: string, file_path: string) => {
    const args = { file_path, content: "new" }, requestId = "mcp-" + id;
    query.outbound(JSON.stringify({ type: "control_request", request_id: "rpc-" + id,
      request: { subtype: "mcp_message", server_name: "cc",
        message: { jsonrpc: "2.0", id: requestId, method: "tools/call",
          params: { name: "Write", arguments: args, _meta: { "claudecode/toolUseId": id } } } },
    }), () => {});
    return tool.handler(args, { requestId });
  };
  return { root, cwd, other, target, ask, call, query, close: () => rmSync(root, { recursive: true, force: true }) };
}

for (const kind of ["home", "file", "directory"]) test("Claude does not treat an indirect " + kind + " path as a project edit", () => {
  const { cwd, other, target, ask, close } = fixture();
  try {
    symlinkSync(target, join(cwd, "file"));
    symlinkSync(other, join(cwd, "link"));
    const path = kind === "home" ? "~/item" : kind === "file" ? "file" : "link/new";
    expect(ask("safe", "new/file")).toBeNull();
    expect(ask("check", path)).not.toBeNull();
    expect(readFileSync(target, "utf8")).toBe("untouched");
  } finally { close(); }
});

for (const change of ["path", "mode", "interrupt", "arguments", "result"]) test("Claude rechecks an automatic edit after a change in " + change, async () => {
  const { root, cwd, target, ask, call, query, close } = fixture();
  try {
    const current = join(cwd, "item"), lock = join(root, "cli-remote/file-locks", createHash("sha256").update(cwd).digest("hex") + ".lock");
    writeFileSync(current, "original");
    expect(ask("safe", "valid")).toBeNull();
    expect((await call("safe", "valid")).isError).not.toBeTrue();
    expect(readFileSync(join(cwd, "valid"), "utf8")).toBe("new");
    expect(ask("edit", "item")).toBeNull();
    let result: Promise<boolean> | undefined;
    await interruptWriter(root, lock, async () => {
      result = call("edit", change === "arguments" ? target : "item").then(v => !!v.isError, () => true);
      await until("Claude edit awaiting lock", () => readdirSync("/proc/self/fd").some(fd => {
        try { return readlinkSync("/proc/self/fd/" + fd) === lock; } catch { return false; }
      }));
      if (change === "path") {
        rmSync(current);
        symlinkSync(target, current);
      } else if (change === "result") {
        query.outbound(JSON.stringify({ type: "result" }), () => {});
      } else if (change !== "arguments") {
        query.inbound(JSON.stringify({ type: "control_request", request_id: "change",
          request: change === "mode" ? { subtype: "set_permission_mode", mode: "default" } : { subtype: "interrupt" } }));
      }
    });
    expect(await result).toBeTrue();
    expect(readFileSync(current, "utf8")).toBe(change === "path" ? "untouched" : "original");
    expect(readFileSync(target, "utf8")).toBe("untouched");
  } finally { close(); }
});
