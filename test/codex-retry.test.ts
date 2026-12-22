import { expect, test } from "bun:test";
import { CodexRetries, retryTiming } from "../src/codex/retry";
import type { UpstreamRetry } from "../src/connections";

const turnId = "01a29b89-0286-76d1-84ba-9a54634c5eae";
const warning = { turnId, willRetry: true, error: { message: "Reconnecting... 1/5", additionalDetails: "private" } };
const log = "WARN \x1b[2mcodex_core::responses_retry\x1b[0m: retrying response stream turn_id=" + turnId +
  ' request=Sampling retries=1 max_retries=5 delay=351.996154754s error_kind="server_overloaded"';

test("Codex retry deadline comes from the diagnostic, never from an error message", () => {
  const before = Date.now();
  const hint = retryTiming(log)!;
  expect(hint.retryAt - before).toBeGreaterThanOrEqual(351997);
  expect(hint.retryAt - Date.now()).toBeLessThanOrEqual(351997);
  expect(retryTiming(log.replace("351.996154754s", "185ms"))!.retryAt - Date.now()).toBeLessThanOrEqual(185);
  expect(retryTiming(log.replace("351.996154754s", "not-known"))).toBeUndefined();
  expect(retryTiming(log.replace("responses_retry", "other"))).toBeUndefined();
});

for (const first of [true, false]) test("retry timing " + (first ? "before" : "after") + " error, isolated to a live turn", () => {
  const states: (UpstreamRetry | undefined)[] = [];
  const retries = new CodexRetries(r => states.push(r && { ...r }));
  const hint = retryTiming(log)!;
  retries.timing({ ...hint, turnId: "foreign" });
  if (first) retries.timing(hint);
  expect(states).toBeEmpty();
  retries.observe("error", warning);
  if (!first) {
    expect(states.at(-1)?.retryAt).toBeUndefined();
    retries.timing(hint);
  }
  expect(states.at(-1)).toEqual({ since: expect.any(Number), attempt: 1, limit: 5, overloaded: true, retryAt: hint.retryAt });
  expect(JSON.stringify(states)).not.toContain("private");
  expect(JSON.stringify(states)).not.toContain(turnId);
  retries.observe("item/started", { turnId: "foreign" });
  retries.observe("thread/tokenUsage/updated", { turnId });
  expect(states.at(-1)).toBeDefined();
  retries.observe("item/agentMessage/delta", { turnId });
  retries.timing(hint);
  expect(states.at(-1)).toBeUndefined();
  retries.observe("error", { ...warning, error: { message: "Reconnecting... 2/5", codexErrorInfo: "serverOverloaded" } });
  expect(states.at(-1)).toMatchObject({ attempt: 2, overloaded: true });
  expect(states.at(-1)?.retryAt).toBeUndefined();
  retries.observe("turn/completed", { turn: { id: turnId, status: "interrupted" } });
  expect(states.at(-1)).toBeUndefined();
  retries.observe("error", warning);
  retries.observe("error", { ...warning, willRetry: false });
  expect(states.at(-1)).toBeUndefined();
});
