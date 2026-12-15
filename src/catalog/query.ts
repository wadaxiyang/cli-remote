import { statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { serviceEnv } from "../daemon";
import { agentEnv } from "../managed/paths";
import { home } from "../platform";
import { failure, type Failure, type Transient } from "./errors";

export type Target = { binary: string; env: NodeJS.ProcessEnv };
export function target(backend: "cc" | "grok" = "grok") {
  const env: NodeJS.ProcessEnv = agentEnv(backend, serviceEnv());
  const binary = Bun.which(backend === "cc" ? "claude" : "grok", { PATH: env.PATH });
  if (!binary) return;
  const dir = env.GROK_HOME || join(home, ".grok");
  // Invalidate after CLI replacement, login changes or a new configured default.
  const cc = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const files = backend === "cc" ? [join(cc, ".credentials.json"), join(cc, "settings.json"), join(cc, "remote-settings.json")]
    : [env.GROK_AUTH_PATH || join(dir, "auth.json"), join(dir, "config.toml")];
  const key = [binary, ...files].map(path => {
    const s = statSync(path, { throwIfNoEntry: false });
    return [path, s?.ino, s?.mtimeMs, s?.size];
  });
  return { binary, env, key: JSON.stringify(key) };
}

type Reading = { status: "available"; observedAt: string; staleReason?: Transient };
export function cachedQuery<T extends Reading>(
  load: (t: Target, signal: AbortSignal) => Promise<T | Failure>,
  ttl: number, timeout: number, expires: (result: T) => number = () => Infinity,
  resolve = target,
) {
  let cached: { key: string; result: T; at: number } | undefined;
  let pending: { key: string; promise: Promise<T | Failure>; controller: AbortController } | undefined;

  async function query(refresh: boolean): Promise<(T & Reading) | Failure> {
    let t;
    try { t = resolve(); } catch { /* Missing or damaged managed CLI. */ }
    if (!t) {
      cached = undefined;
      pending?.controller.abort();
      return failure("missing_cli");
    }
    const { key } = t;
    if (pending?.key === key) return pending.promise;
    if (cached?.key !== key) cached = undefined;
    if (cached && !cached.result.staleReason && !refresh && Date.now() < Math.min(cached.at + ttl, expires(cached.result))) return cached.result;
    pending?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const promise = run(t, signal).finally(() => {
      if (pending?.controller === controller) pending = undefined;
    });
    pending = { key, promise, controller };
    return promise;
  }

  async function run(t: Target & { key: string }, stop: AbortSignal): Promise<T | Failure> {
    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.any([stop, AbortSignal.timeout(timeout)]);
      const result = await load(t, signal).catch(() => failure(signal.aborted ? "timeout" : "query_failed"));
      if (stop.aborted) return failure("query_failed");
      if (result.status === "available") {
        cached = { key: t.key, at: Date.now(), result };
        return result;
      }
      const { reason } = result;
      if (reason !== "timeout" && reason !== "network" && reason !== "upstream") {
        cached = undefined;
        return result;
      }
      if (attempt === 0) {
        await delay(300, undefined, { signal: stop }).catch(() => {});
        if (stop.aborted) return failure("query_failed");
        continue;
      }
      // Never extend the original reading or carry it past a quota reset.
      if (cached && Date.now() < Math.min(cached.at + 10 * 60_000, expires(cached.result))) {
        try {
          if (resolve()?.key !== t.key) return result;
        } catch { return result; }
        cached.result = { ...cached.result, staleReason: reason };
        return cached.result;
      }
      return result;
    }
  }
  return { query, busy: () => !!pending, stop: () => pending?.controller.abort() };
}
