// Periodic end-to-end complement to reliability.ts. Each run starts new
// adapters, CLI processes, a mock model and a private daemon. Keep only totals.
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLineParser } from "../src/wire";
import { pressure } from "./reliability-proc";

const rounds = Number(process.env.SOAK_ROUNDS ?? 1);
const period = Number(process.env.SOAK_PERIOD_SECONDS ?? 0);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 1440 ||
    !Number.isSafeInteger(period) || period < 0 || period > 3600) throw Error("invalid rounds or period");
const real = process.env.CLI_REMOTE_TEST_SSH === "1";
const dsh = process.env.CLI_REMOTE_TEST_DSH;
const grok = process.env.CLI_REMOTE_TEST_GROK;
const cases = [
  ["codex", "codex", "^Codex daemon resumes"],
  ["cc", "claude", "^Claude ACP via cli-remoted "],
  grok ? ["grok", "grok-native", "^public Grok with a local streaming model during SSH loss, allow$"] :
    ["grok", "worker-acp", "^grok uses worker MCP"],
  dsh ? ["dsh", "dsh-review", "^DSH experimental Auto reviews"] : ["dsh", "worker-acp", "^dsh uses worker MCP"],
] as const;
const interrupt = new AbortController();
const stop = () => interrupt.abort();
process.once("SIGINT", stop).once("SIGTERM", stop);
const start = performance.now();
const ms = () => Math.round(performance.now() - start);
const emit = (event: string, data: object) => console.log(JSON.stringify({ event, ms: ms(), ...data }));
let backend: string = "setup", round = 0, passed = 0;

async function exercise(file: string, pattern: string) {
  const home = mkdtempSync(join(tmpdir(), "cr-adapter-"));
  const tmp = join(home, "tmp");
  try {
    mkdirSync(tmp);
    const env = { HOME: home, PATH: process.env.PATH, TMPDIR: tmp, SHELL: "/bin/bash",
      CLI_REMOTE_TEST_SSH: real ? "1" : "0", CLI_REMOTE_TEST_DSH: dsh, CLI_REMOTE_TEST_GROK: grok,
      CLI_REMOTE_TEST_CLAUDE_BIN: process.env.CLI_REMOTE_TEST_CLAUDE_BIN,
      CLI_REMOTE_TEST_CLAUDE_VERSION: process.env.CLI_REMOTE_TEST_CLAUDE_VERSION };
    const began = ms();
    const child = Bun.spawn([process.execPath, "--no-env-file", "test", "test/e2e/" + file + ".test.ts", "-t", pattern],
      { cwd: join(import.meta.dir, ".."), env, stdio: ["ignore", "ignore", "pipe"] });
    let pass = 0, checks = 0;
    let failure: string | undefined, failureLine: number | undefined;
    const location = new RegExp("^ +at .*/" + file + "\\.test\\.ts:(\\d+):");
    const lines = createLineParser(line => {
      if (line.startsWith("(pass) ")) pass++;
      const count = /^\s*(\d+) expect\(\) calls/.exec(line);
      if (count) checks = Number(count[1]);
      // Classify diagnostics without retaining output, paths or protocol data.
      if (line.startsWith("error: timeout:") || line.startsWith("error: Test timed out") ||
          /^\s*\^ this test timed out after \d+ms\.$/.test(line)) failure ??= "timeout";
      if (line.startsWith("error: bad exit:")) failure ??= "client exit";
      if (line.startsWith("error: expect(")) failure ??= "assertion";
      const frame = location.exec(line);
      if (frame) failureLine ??= Number(frame[1]);
    });
    for await (const data of child.stderr) lines.push(data);
    lines.flush();
    const code = await child.exited;
    const remaining = readdirSync(tmp).length;
    const ok = !code && pass === 1 && checks > 0 && remaining === 0;
    emit("case", { round, backend, ok, checks, elapsedMs: ms() - began, remaining, maxRss: child.resourceUsage()?.maxRSS,
      ...(!ok && { code, failure: failure ?? "fixture failed", failureLine, ...pressure() }) });
    if (!ok) throw Error();
    passed++;
  } finally { rmSync(home, { recursive: true, force: true }); }
}

try {
  emit("start", { utc: new Date().toISOString(), rounds, period, real, dshReview: !!dsh, nativeGrok: !!grok });
  while (round < rounds) {
    const wait = round * period * 1000 - ms();
    if (wait > 0) await delay(wait, undefined, { signal: interrupt.signal });
    round++;
    for (const [name, file, pattern] of cases) {
      interrupt.signal.throwIfAborted();
      backend = name;
      await exercise(file, pattern);
    }
  }
  interrupt.signal.throwIfAborted();
  emit("done", { utc: new Date().toISOString(), rounds, passed });
} catch {
  console.error(JSON.stringify({ event: "failed", round, backend, passed }));
  process.exitCode = 1;
} finally { process.off("SIGTERM", stop).off("SIGINT", stop); }
