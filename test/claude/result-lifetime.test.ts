import { expect, test } from "bun:test";
import { resultProbe } from "../../scripts/reliability-results";
import { rewriter } from "../../src/claude/proxy";
import type { ToolStash } from "../../src/claude/tools";

test("a fresh MCP request cannot inherit a previous Claude result under a reused tool ID", () => {
  const probe = resultProbe();
  for (const text of ["first", "second"]) {
    const step = probe.begin("tool", text);
    expect(step.hook()).toBe(text);
    expect(step.live()).toBe(text);
    expect(step.mirror()).toBe(text);
    step.finish();
  }
});

test("Claude result delivery tolerates interleaved turns and delayed mirror writes", () => {
  const probe = resultProbe();
  const first = probe.begin("1", "one");
  expect(first.hook()).toBe("one");
  expect(first.live()).toBe("one");
  first.finish();
  const second = probe.begin("2", "two");
  expect(second.mirror()).toBe("two");
  expect(first.mirror()).toBe("one");
  expect(second.live()).toBe("two");
  expect(second.hook()).toBe("two");
  second.finish();
  expect(probe.idle()).toBeTrue();
});

test("a denied Claude tool cannot consume the next turn's identical MCP arguments", () => {
  const stash: ToolStash = new Map();
  const { outbound } = rewriter({ cwd: "/work", hostDir: "host", mode: "default" }, stash);
  const send = (frame: object) => JSON.parse(outbound(JSON.stringify(frame), () => {})!);
  const input = { file_path: "/work/item" };
  const announce = (id: string) => send({ type: "assistant", message: {
    content: [{ type: "tool_use", id, name: "mcp__cc__Read", input }],
  } });
  announce("denied");
  send({ type: "result" });
  announce("approved");
  send({ type: "control_request", request_id: "rpc", request: { subtype: "mcp_message", server_name: "cc",
    message: { jsonrpc: "2.0", id: "new", method: "tools/call", params: { name: "Read", arguments: input } } } });
  stash.set("new", { tool: "Read", output: { type: "text", file: {
    filePath: input.file_path, content: "value", numLines: 1, totalLines: 1, startLine: 1,
  } } });
  const result = (tool_use_id: string) => send({ type: "user", message: {
    content: [{ type: "tool_result", tool_use_id, content: "raw" }],
  } }).tool_use_result;
  expect(result("denied")).toBeUndefined();
  expect(result("approved").file.content).toBe("value");
  expect(stash.size).toBe(0);
});
