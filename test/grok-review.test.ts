import { expect, test } from "bun:test";
import { autoHook, GrokReview } from "../src/grok/review";

const input = { command: "git diff --stat" };
const hook = {
  sessionId: "test", toolUseId: "call", toolName: "worker__Bash",
  permissionMode: "auto", toolInputTruncated: false,
  toolInput: { tool_name: "worker__Bash", tool_input: input },
};

test("Grok only accepts complete Auto callbacks for matching worker tools", () => {
  for (const change of [
    { permissionMode: "default" }, { permissionMode: "bypassPermissions" },
    { toolInputTruncated: true }, { toolInputTruncated: undefined },
    { toolName: "worker__Read" }, { toolName: "Bash", toolInput: input },
    { toolUseId: "" }, { sessionId: undefined }, { toolInput: null },
  ]) expect(autoHook({ ...hook, ...change })).toBeUndefined();
  const review = new GrokReview();
  review.observe(autoHook(hook)!);
  expect(review.consume("worker__Bash", { command: "git diff" })).toBeFalse();
  expect(review.consume("worker_test__Bash", input)).toBeFalse();
  expect(review.consume("worker__Bash", input)).toBeTrue();
  expect(review.consume("worker__Bash", input)).toBeFalse();
});

test("Grok manual approval supersedes a pending external MCP call even with a different prompt ID", () => {
  const review = new GrokReview();
  const args = { ref: { id: 1 } };
  const external = autoHook({ ...hook, toolName: "mcp__worker_docs__lookup", toolInput: args })!;
  review.observe(external);
  review.manual("other", "worker_docs__lookup", { ref: { id: 1 } });
  expect(review.consume("worker_docs__lookup", args)).toBeFalse();
  review.observe({ ...external, toolCallId: "call-2" });
  expect(review.consume("worker_docs__lookup", args)).toBeTrue();
});
