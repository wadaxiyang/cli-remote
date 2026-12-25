// Race independent ACP processes opening the same fresh state. Each round
// gets a fresh worker identity, project, workspace and Codex owner file.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { publishOnce, readMarker, workspaceState } from "../src/platform";

const workers = Number(process.env.SOAK_WORKERS ?? 8);
const rounds = Number(process.env.SOAK_ROUNDS ?? 100);
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 10000 ||
    !Number.isSafeInteger(workers) || workers < 2 || workers > 16) throw Error("invalid rounds or workers");

async function exercise(index: number) {
  if (process.env.HOME !== process.cwd() || process.env.TMPDIR !== process.cwd() || !basename(process.cwd()).startsWith("cr-race-"))
    throw new Error("missing isolated race directory");
  let rejected = 0;
  for (let n = 0; n < rounds; ++n) {
    const project = join(process.env.HOME!, String(n));
    mkdirSync(project, { recursive: true, mode: 0o700 });
    writeFileSync(join(project, String(index)), "", { flag: "wx" });
    const deadline = performance.now() + 10000;
    for (let i = 0; i < workers; ++i) {
      while (!existsSync(join(project, String(i)))) {
        if (performance.now() > deadline) throw Error("barrier timed out");
        await Bun.sleep(1);
      }
    }
    try {
      const worker = join(project, "worker");
      publishOnce(worker, randomUUID());
      const id = readMarker(worker, 36, true);
      const scope = workspaceState("codex", "center", project, id, project);
      const owner = join(scope, ".recovery-key");
      publishOnce(owner, randomUUID());
      if (id.length !== 36 || readMarker(owner, 36, true).length !== 36) rejected++;
    } catch { rejected++; }
  }
  console.log(rejected);
}

async function race() {
  const home = mkdtempSync(join(tmpdir(), "cr-race-"));
  const children: Bun.Subprocess<"ignore", "pipe", "ignore">[] = [];
  const start = performance.now();
  try {
    for (let i = 0; i < workers; ++i) {
      children.push(Bun.spawn([process.execPath, "--no-env-file", import.meta.path, String(i)], {
        cwd: home, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH, SOAK_ROUNDS: String(rounds), SOAK_WORKERS: String(workers) },
        stdin: "ignore", stdout: "pipe", stderr: "ignore",
      }));
    }
    const failures = await Promise.all(children.map(async child => {
      const reply = await new Response(child.stdout).text();
      if (await child.exited !== 0 || !/^\d+\n$/.test(reply)) throw Error("state initializer failed");
      return Number(reply);
    }));
    const rejected = failures.reduce((a, b) => a + b, 0);
    return { workers, rounds, attempts: workers * rounds, rejected, ms: Math.round(performance.now() - start) };
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(child => child.exited));
    rmSync(home, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const index = process.argv[2];
  if (index === undefined) {
    const result = await race();
    console.log(JSON.stringify(result));
    if (result.rejected) process.exitCode = 1;
  } else if (/^\d+$/.test(index) && Number(index) < workers) await exercise(Number(index));
  else throw Error("invalid worker index");
}
