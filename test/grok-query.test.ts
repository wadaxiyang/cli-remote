import { expect, test } from "bun:test";
import { cachedQuery } from "../src/catalog/query";
import { failure } from "../src/catalog/errors";

const good = { status: "available" as const, observedAt: "2026-01-01T00:00:00.000Z" };
const target = () => ({ key: "one", env: {}, binary: "grok" });

test("concurrent Grok reads share a timed out attempt, retry and cached success", async () => {
  let calls = 0;
  const service = cachedQuery(async (_, signal) => {
    if (++calls === 1) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("timeout");
    }
    return good;
  }, 60_000, 30, undefined, target);
  expect(await Promise.all([service.query(false), service.query(true)])).toEqual([good, good]);
  expect(await service.query(false)).toBe(good);
  expect(calls).toBe(2);
});

test("Grok refresh failures retain the timestamp, never suppress a retry or cross a reset", async () => {
  let reset = Infinity, offline = false;
  const service = cachedQuery(async () => offline ? failure("upstream") : good, 60_000, 1000, () => reset, target);
  await service.query(false);
  offline = true;
  expect(await service.query(true)).toEqual({ ...good, staleReason: "upstream" });
  reset = Date.now();
  expect(await service.query(false)).toEqual(failure("upstream"));
});

test("Grok discards the previous login's cache and never retries a protocol error", async () => {
  let calls = 0, key = "one";
  const service = cachedQuery(async () => {
    calls++;
    return key === "one" ? good : failure("protocol");
  }, 60_000, 1000, undefined, () => ({ ...target(), key }));
  expect(await service.query(false)).toEqual(good);
  key = "two";
  expect(await service.query(false)).toEqual(failure("protocol"));
  expect(calls).toBe(2);
});
