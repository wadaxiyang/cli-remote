import { stripVTControlCharacters } from "node:util";
import { linkMetrics, type UpstreamRetry } from "../connections";
import type { Frame } from "../wire";

// App Server 0.178 reports willRetry over RPC, but the backoff only appears
// in its responses_retry diagnostic. Never publish error text or tracing spans.
export type RetryTiming = {
  turnId: string; attempt: number; limit: number; retryAt: number; overloaded: boolean;
};

export function retryTiming(line: string): RetryTiming | undefined {
  const text = stripVTControlCharacters(line);
  const match = /codex_core::responses_retry:\s+retrying response stream turn_id=([\da-f-]{36}) request=\w+ retries=(\d+) max_retries=(\d+) delay=([\d.]+)(ms|s|µs|ns) error_kind="(\w+)"/.exec(text);
  if (!match) return;
  const [, turnId, count, max, value, unit, kind] = match;
  const ms = Number(value) * (unit === "s" ? 1000 : unit === "ms" ? 1 : unit === "µs" ? 0.001 : 0.000001);
  const attempt = Number(count), limit = Number(max);
  if (!(ms >= 0 && ms <= 86_400_000 && attempt > 0 && attempt <= limit && Number.isSafeInteger(limit))) return;
  return { turnId, attempt, limit, retryAt: Date.now() + Math.ceil(ms), overloaded: kind === "server_overloaded" };
}

// stderr and stdout can arrive in either order. A timing hint alone cannot
// start a warning, and a late hint must never revive a finished turn.
export class CodexRetries {
  private hint?: RetryTiming;
  private current?: { turnId: string; retry: UpstreamRetry };

  constructor(private publish = (upstreamRetry?: UpstreamRetry) => linkMetrics({ upstreamRetry })) {}

  timing = (hint: RetryTiming) => {
    this.hint = hint;
    if (this.current?.turnId === hint.turnId && (!this.current.retry.attempt || this.current.retry.attempt === hint.attempt)) this.report();
  };

  private report() {
    const { turnId, retry } = this.current!;
    const hint = this.hint;
    if (hint?.turnId === turnId && (!retry.attempt || hint.attempt === retry.attempt)) {
      retry.attempt = hint.attempt;
      retry.limit = hint.limit;
      retry.retryAt = hint.retryAt;
      retry.overloaded ||= hint.overloaded;
      this.hint = undefined;
    }
    this.publish(retry);
  }

  observe(method: string, p: NonNullable<Frame["params"]>) {
    const turnId = p.turnId ?? p.turn?.id;
    if (method === "error" && p.willRetry === true && typeof turnId === "string") {
      const match = /\b(\d{1,6})\/(\d{1,6})\b/.exec(p.error?.message ?? "");
      this.current = { turnId, retry: {
        since: Date.now(), overloaded: p.error?.codexErrorInfo === "serverOverloaded",
        attempt: Number(match?.[1]) || undefined, limit: Number(match?.[2]) || undefined,
      } };
      this.report();
    } else if (this.current && this.current.turnId === turnId &&
      (method === "turn/completed" || method === "error" || method.startsWith("item/"))) {
      this.current = undefined;
      this.publish(undefined);
    }
  }
}
