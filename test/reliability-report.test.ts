import { expect, test } from "bun:test";
import { cleanupState, pressure, readProcessTree, resources } from "../scripts/reliability-proc";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("soak reports require a complete, ordered run with every lane and resource sample", () => {
  const sample = { daemonRss: 8192, daemonFds: 9, rss: 9120, fds: 13, children: 2, ssh: 0, orphans: 0,
    zombies: 0, bytes: 10, files: 1, dbBytes: 0, temporary: 0, instances: 0, closing: 0, replay: 0 };
  const totals = (n: number) => ({ completed: n, opened: n, cuts: n, recovered: n, executions: n });
  const input = [
    { event: "start", ms: 0, format: 2, utc: new Date(0).toISOString(), duration: 1, workers: 2, turns: 1, interval: 100, real: false },
    { event: "baseline", ms: 1, ...totals(0), cycles: 0, ...sample },
    { event: "recovered", ms: 900, index: 1, backend: "dsh", latency: 310, attempts: 1, completionMs: 400 },
    { event: "recovered", ms: 1000, index: 0, backend: "grok", latency: 450, attempts: 2, completionMs: 520 },
    { event: "active", ms: 1001, ...totals(2), cycles: 0, ...sample, instances: 2 },
    { event: "idle", ms: 1120, ...totals(2), cycles: 1, ...sample },
    { event: "done", ms: 1200, ...totals(2), cycles: 1, utc: new Date(1200).toISOString() },
  ];
  const root = mkdtempSync(join(tmpdir(), "cr-summary-"));
  try {
    const file = join(root, "input");
    const run = (rows: object[]) => {
      writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n"));
      return Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../scripts/reliability-report.ts"), file]);
    };
    const valid = run(input);
    expect(valid.exitCode).toBe(0);
    expect(JSON.parse(valid.stdout.toString())).toMatchObject({
      transport: "fake SSH", cycles: 1, sessions: 2, recovered: 2, executions: 2,
      latencyMs: { all: { p50: 310, p95: 450 }, dsh: { count: 1 }, grok: { count: 1 } },
      idle: { daemonFds: { min: 9, max: 9 } },
      hourly: [{ hour: 1, recovered: 2, p95Ms: 450, activeDaemonKiB: 8192, activeTreeKiB: 9120, idleDaemonKiB: 8192 }],
    });
    const replace = (index: number, fields: object) => input.map((r, i) => i === index ? { ...r, ...fields } : r);
    // A process waiting for hours after a single short sample has not
    // exercised the requested workload continuously.
    const gap = replace(0, { duration: 7200 }).map((row, index) =>
      index === 6 ? { ...row, ms: 7200000, utc: new Date(7200000).toISOString() } : row);
    expect(run(gap).exitCode).toBe(1);
    const suspended = gap.map((row, i) => i === 0 ? { ...row, duration: 3600 } : row);
    expect(run(suspended).exitCode).toBe(1);
    expect(JSON.parse(valid.stdout.toString())).toMatchObject({
      sampling: { firstActiveMs: 1001, lastActiveMs: 1001, finishMs: 199, intervalsMs: { count: 0 } },
    });
    const bad = [input.slice(0, -1), input.filter((_, i) => i !== 3), replace(5, { ssh: 1 }),
      replace(6, { executions: 1 }), replace(0, { duration: 2 }), replace(4, { daemonFds: undefined }),
      replace(1, { instances: 1 }), replace(3, { backend: "dsh" }), replace(2, { index: 0 }),
      replace(3, { ms: 500 }), replace(3, { attempts: 0 }), replace(4, { cycles: 1 }), replace(5, { replay: 1 }),
      replace(0, { duration: "private-fixture-data" }), replace(6, { utc: "private-fixture-data" })];
    const accepted: number[] = [];
    for (const [index, rows] of bad.entries()) {
      const result = run(rows);
      if (!result.exitCode) accepted.push(index);
      expect(result.stderr.toString()).not.toContain("private-fixture-data");
    }
    expect(accepted).toEqual([]);
    expect(JSON.parse(valid.stdout.toString())).toMatchObject({ attempts: 3, completionMs: { p95: 520 } });
    const native = replace(0, { native: true });
    expect(run(native).exitCode).not.toBe(0);
    const paired = native.map((r, i) => i === 2 ? { ...r, backend: "cc" } : i === 3 ? { ...r, backend: "codex" } : r);
    expect(JSON.parse(run(paired).stdout.toString())).toMatchObject({
      native: true, attemptsByBackend: { codex: 2, cc: 1 }, latencyMs: { codex: { count: 1 }, cc: { count: 1 } },
    });
    const disk = paired.map((r, i) => {
      if (i === 0) return { ...r, format: 3 };
      if (i === 1 || i === 4 || i === 5)
        return { ...r, pluginBytes: 0, historyBytes: i, bunCacheBytes: 1, codexDbBytes: 2 };
      return r;
    });
    expect(JSON.parse(run(disk).stdout.toString())).toMatchObject({
      active: { historyBytes: { max: 4 } }, idle: { historyBytes: { last: 5 }, pluginBytes: { last: 0 } },
    });
    for (const fields of [{ pluginBytes: undefined }, { historyBytes: 100 }, { codexDbBytes: -2 }])
      expect(run(disk.map((r, i) => i === 4 ? { ...r, ...fields } : r)).exitCode).toBe(1);
    const window = disk.map((r, i) => {
      if (i === 0) return { ...r, format: 4, spoolBytes: 12 };
      if (i === 4) return { ...r, maxReplay: 12, replay: 20, baseSeq: 3, outSeq: 8 };
      if (i === 1 || i === 5) return { ...r, maxReplay: 0, baseSeq: 0, outSeq: 0 };
      return r;
    });
    expect(JSON.parse(run(window).stdout.toString()).replayWindow).toEqual({
      capacityPerInstance: 12, maxPerInstance: 12, advancedSamples: 1, outputLines: 8, unavailableLines: 3,
    });
    for (const fields of [{ maxReplay: 13 }, { maxReplay: 9 }, { outSeq: undefined }, { baseSeq: 9 }, { outSeq: 25 }])
      expect(run(window.map((r, i) => i === 4 ? { ...r, ...fields } : r)).exitCode).toBe(1);
    expect(run(window.map((r, i) => i === 5 ? { ...r, baseSeq: 1, outSeq: 1 } : r)).exitCode).toBe(1);
    const twice = (baseSeq: number, outSeq: number) => [
      { ...window[0], turns: 2 }, ...window.slice(1, 5),
      { ...window[2], ms: 1040 }, { ...window[3], ms: 1050 },
      { ...window[4], ms: 1060, baseSeq, outSeq }, ...window.slice(5),
    ].map((r, i) => i < 7 ? r : { ...r, completed: 4, cuts: 4, recovered: 4, executions: 4 });
    expect(JSON.parse(run(twice(3, 9)).stdout.toString()).replayWindow).toMatchObject({
      outputLines: 9, unavailableLines: 3, advancedSamples: 1,
    });
    expect(run(twice(2, 9)).exitCode).toBe(1);
    expect(run(twice(3, 7)).exitCode).toBe(1);
    const observed = (scheduler: boolean) => window.map((r, i) => {
      if (i === 0) return { ...r, format: 5, scheduler };
      if (i === 1 || i === 4 || i === 5)
        return { ...r, samplerRss: 8000 + i, samplerFds: 15, freeBytes: 8192 - i, procRetries: i,
          ...(scheduler && { daemonCpuUs: i * 100, daemonWaitUs: i * 2 }) };
      return r;
    });
    expect(JSON.parse(run(observed(true)).stdout.toString())).toMatchObject({
      daemonMainThread: { cpuUs: 400, waitUs: 8 }, active: { samplerRss: { last: 8004 } },
      idle: { freeBytes: { min: 8187 }, samplerFds: { max: 15 } },
    });
    expect(JSON.parse(run(observed(false)).stdout.toString())).not.toHaveProperty("daemonMainThread");
    const held = observed(true).map<object>((row, i) => {
      if (i === 0) return { ...row, approvalMs: 200 };
      if (i === 2) return { ...row, approvalWaitMs: 202 };
      if (i === 1 || i === 4 || i === 5) return { ...row, sshWorker: 0, sshHelper: 0 };
      return row;
    });
    expect(JSON.parse(run(held).stdout.toString()).approvalWait).toMatchObject({
      requestedMs: 200, actualMs: { count: 1, p50: 202 },
    });
    for (const [index, fields] of [
      [0, { approvalMs: -1 }], [2, { approvalWaitMs: undefined }], [2, { approvalWaitMs: 199 }],
      [2, { approvalWaitMs: 1000 }], [3, { approvalWaitMs: 202 }], [4, { sshHelper: 1 }], [4, { sshWorker: 1 }],
    ] as const) expect(run(held.map((r, i) => i === index ? { ...r, ...fields } : r)).exitCode).toBe(1);
    const watched = held.map((row, i) => {
      if (i === 0) return { ...row, real: true, watchAuth: true };
      if (i === 2) return { ...row, probes: 2 };
      if (i === 4) return { ...row, ssh: 2, sshWorker: 2 };
      return row;
    });
    expect(JSON.parse(run(watched).stdout.toString()).statusProbes).toBe(2);
    for (const [index, fields] of [
      [0, { watchAuth: "yes" }], [2, { probes: 0 }], [2, { probes: undefined }], [2, { probes: 3 }], [3, { probes: 1 }],
    ] as const) expect(run(watched.map((r, i) => i === index ? { ...r, ...fields } : r)).exitCode).toBe(1);
    for (const fields of [{ samplerRss: undefined }, { samplerFds: 0 }, { freeBytes: -1 }, { procRetries: 0 },
      { daemonCpuUs: 99 }, { daemonWaitUs: 11 }, { daemonWaitUs: undefined }])
      expect(run(observed(true).map((r, i) => i === 4 ? { ...r, ...fields } : r)).exitCode).toBe(1);
    for (const fields of [{ scheduler: undefined }, { format: 6 }])
      expect(run(observed(true).map((r, i) => i === 0 ? { ...r, ...fields } : r)).exitCode).toBe(1);
    const adapters = [
      { event: "start", ms: 0, utc: new Date(0).toISOString(), rounds: 1, period: 0, real: true, dshReview: true },
      ...["codex", "cc", "grok", "dsh"].map((backend, i) => ({ backend, event: "case", round: 1, ok: true,
        ms: (i + 1) * 1000, checks: i + 1, elapsedMs: 1000, remaining: 0, maxRss: 1_000_000 })),
      { event: "done", ms: 4000, utc: new Date(4000).toISOString(), rounds: 1, passed: 4 },
    ];
    expect(JSON.parse(run(adapters).stdout.toString())).toMatchObject({
      transport: "OpenSSH loopback", nativeGrok: false, passed: 4, backends: { dsh: { checks: 4, elapsedMs: { p95: 1000 } } },
    });
    for (const fields of [{ ok: false }, { remaining: 1 }, { backend: "cc" }, { checks: 0 }, { maxRss: undefined }]) {
      expect(run(adapters.map((r, i) => i === 1 ? { ...r, ...fields } : r)).exitCode).toBe(1);
    }
    expect(run(adapters.slice(0, -1)).exitCode).toBe(1);
    const premature = [
      { ...adapters[0], rounds: 2, period: 60 }, ...adapters.slice(1, 5),
      ...adapters.slice(1, 5).map((r, i) => ({ ...r, ms: 5000 + 1000 * i, round: 2 })),
      { ...adapters.at(-1), rounds: 2, passed: 8, ms: 64000, utc: new Date(64000).toISOString() },
    ];
    expect(run(premature).exitCode).toBe(1);
    const paced = premature.map((r, i) => i > 4 && i < 9 ? { ...r, ms: r.ms! + 56000 } : r);
    expect(run(paced).exitCode).toBe(0);
    const nativeGrok = (value: unknown) => adapters.map((r, i) => i === 0 ? { ...r, nativeGrok: value } : r);
    expect(JSON.parse(run(nativeGrok(true)).stdout.toString()).nativeGrok).toBeTrue();
    expect(run(nativeGrok("yes")).exitCode).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("failure diagnostics keep only host counters, even without PSI", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-host-"));
  try {
    writeFileSync(join(root, "loadavg"), "3.50 2.00 1.00 1/2 12345\n");
    writeFileSync(join(root, "meminfo"), "MemFree: 1 kB\nMemAvailable:  2048 kB\n");
    expect(JSON.parse(JSON.stringify(pressure(root)))).toEqual({ load1: 3.5, availableKiB: 2048 });
    mkdirSync(join(root, "pressure"));
    writeFileSync(join(root, "pressure/io"), "some avg10=7.1 avg60=2.0\nfull avg10=4.0 avg60=1.0\n");
    writeFileSync(join(root, "pressure/cpu"), "some avg10=2.5 avg60=1.0\n");
    expect(pressure(root)).toEqual({ load1: 3.5, availableKiB: 2048, cpuSome10: 2.5, ioSome10: 7.1, ioFull10: 4 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("unreaped descendants count as zombies without sampling released resources", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-proc-"));
  const seen = new Map<number, string>();
  const child = process.pid + 1, dead = child + 1;
  function task(pid: number, state: string, born: number, children = "") {
    const dir = join(root, String(pid));
    mkdirSync(join(dir, "task/main"), { recursive: true });
    writeFileSync(join(dir, "stat"), pid + " (ssh) " + state + " " + "0 ".repeat(18) + born + " 0");
    writeFileSync(join(dir, "task/main/children"), children);
    writeFileSync(join(dir, "status"), "VmRSS: 42 kB\n");
    mkdirSync(join(dir, "fd"), { recursive: true });
    writeFileSync(join(dir, "fd/0"), "");
  }
  try {
    task(process.pid, "S", 1, String(child));
    task(child, "S", 2, String(dead));
    task(dead, "Z", 3);
    expect(resources(child, seen, root)).toMatchObject({ children: 2, orphans: 0, zombies: 1, rss: 42, fds: 1 });
    for (const role of ["helper", "worker", undefined] as const) {
      expect(resources(child, seen, root, () => role)).toMatchObject({
        ssh: 1, sshWorker: Number(role === "worker"), sshHelper: Number(role === "helper"),
      });
    }
    task(child, "S", 2);
    expect(resources(child, seen, root)).toMatchObject({ children: 2, orphans: 1, zombies: 1 });
    task(dead, "S", 4);
    expect(resources(child, seen, root)).toMatchObject({ children: 1, orphans: 0, zombies: 0, rss: 42, fds: 1 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cleanup tracks an exiting task and its descendants after its fd table becomes inaccessible", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-proc-close-"));
  const seen = new Map<number, string>();
  const daemon = process.pid + 1, exiting = daemon + 1, zombie = exiting + 1;
  function task(pid: number, state: string, child?: number) {
    const dir = join(root, String(pid));
    mkdirSync(join(dir, "task/main"), { recursive: true });
    writeFileSync(join(dir, "stat"), pid + " (test) " + state + " " + "0 ".repeat(18) + pid + " 0");
    writeFileSync(join(dir, "task/main/children"), child ? String(child) : "");
    writeFileSync(join(dir, "status"), "VmRSS: 42 kB\n");
  }
  const broken = join(root, String(exiting), "fd"), open = join(root, String(daemon), "fd");
  const full = () => resources(daemon, seen, root);
  const closing = () => cleanupState(daemon, seen, root);
  try {
    task(process.pid, "S", daemon);
    task(daemon, "S", exiting);
    task(exiting, "S", zombie);
    task(zombie, "Z");
    mkdirSync(open);
    writeFileSync(join(open, "0"), "");
    // Reproduce EACCES across both reads. Root can read a mode-000
    // directory, so give it a non-directory to model the unavailable table.
    const rootUser = process.getuid?.() === 0;
    if (rootUser) writeFileSync(broken, "");
    else mkdirSync(broken, { mode: 0 });
    await expect(readProcessTree(full, () => {})).rejects.toMatchObject({ code: rootUser ? "ENOTDIR" : "EACCES" });
    expect(await readProcessTree(closing, () => {})).toEqual({
      daemonRss: 42, daemonFds: 1, children: 3, orphans: 0, zombies: 1,
    });
    task(daemon, "S");
    expect(closing()).toMatchObject({ children: 3, orphans: 1, zombies: 1 });
    chmodSync(broken, 0o700);
    rmSync(join(root, String(exiting)), { recursive: true });
    expect(closing()).toMatchObject({ children: 2, orphans: 1, zombies: 1 });
    rmSync(join(root, String(zombie)), { recursive: true });
    expect(closing()).toEqual({ daemonRss: 42, daemonFds: 1, children: 1, orphans: 0, zombies: 0 });
    expect(full()).toMatchObject({ children: 1, rss: 42, fds: 1 });
    rmSync(open, { recursive: true });
    writeFileSync(open, "");
    await expect(readProcessTree(closing, () => {})).rejects.toMatchObject({ code: "ENOTDIR" });
  } finally {
    if (existsSync(broken)) chmodSync(broken, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a transient proc permission error can discard a partial tree sample", async () => {
  let retries = 0;
  const retry = () => retries++;
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  expect(await readProcessTree(() => {
    if (!retries) throw denied;
    return { children: 3 };
  }, retry)).toEqual({ children: 3 });
  expect(retries).toBe(1);
  await expect(readProcessTree(() => { throw denied; }, retry)).rejects.toBe(denied);
  expect(retries).toBe(2);
  await expect(readProcessTree(() => { throw new Error("other"); }, retry)).rejects.toThrow("other");
  expect(retries).toBe(2);
});

test("outage reports require a live return and a distinct naturally expired execution", () => {
  const root = mkdtempSync(join(tmpdir(), "cr-outage-report-"));
  const rows = [
    { event: "start", ms: 0, utc: new Date(0).toISOString(), real: true, lingerMs: 30000 },
    { event: "live", ms: 16240, offlineMs: 15002, recoveryMs: 900 },
    { event: "expired", ms: 32300, attempts: 12, historyMs: 350, executions: 1 },
    { event: "done", ms: 33000, utc: new Date(33000).toISOString() },
  ];
  try {
    const file = join(root, "log");
    const run = (input: object[]) => {
      writeFileSync(file, input.map(row => JSON.stringify(row)).join("\n"));
      return Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../scripts/reliability-report.ts"), file]);
    };
    const result = run(rows);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      transport: "OpenSSH loopback", lingerMs: 30000, live: { offlineMs: 15002, recoveryMs: 900 },
      expired: { attempts: 12, historyMs: 350, executions: 1 },
    });
    for (const [index, changes] of [[0, { lingerMs: 40000 }], [1, { offlineMs: 1000 }], [1, { recoveryMs: -1 }],
      [2, { attempts: 1 }], [2, { event: "live" }], [2, { executions: 2 }], [2, { historyMs: "private" }]] as const) {
      const rejected = run(rows.map((row, i) => i === index ? { ...row, ...changes } : row));
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr.toString()).not.toContain("private");
    }
    expect(run(rows.filter((_, i) => i !== 1)).exitCode).not.toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
