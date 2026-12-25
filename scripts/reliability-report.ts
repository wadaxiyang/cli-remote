export {};

// Summarize the soak's aggregate JSONL. An interrupted/truncated run cannot
// silently become a 100% success report. Never echo input lines or paths.
const disk = ["pluginBytes", "historyBytes", "bunCacheBytes", "codexDbBytes"] as const;
const observer = ["samplerRss", "samplerFds", "freeBytes", "procRetries"] as const;
const scheduler = ["daemonCpuUs", "daemonWaitUs"] as const;
const numeric = [...disk, "daemonRss", "daemonFds", "rss", "fds", "children", "ssh", "orphans", "zombies",
  "bytes", "files", "dbBytes", "temporary", "instances", "closing", "replay"] as const;
type Metric = typeof numeric[number] | typeof observer[number] | typeof scheduler[number];
type Sample = Record<Metric | "ms" | "maxReplay" | "baseSeq" | "outSeq", number>;
type Recovery = { ms: number; latency: number; backend: string; completionMs: number; attempts: number;
  approvalWaitMs?: number; probes?: number };

function distribution(values: number[]) {
  const sorted = values.sort((a, b) => a - b);
  if (!sorted.length) return { count: 0 };
  const percentile = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  return { count: sorted.length, min: sorted[0], p50: percentile(.5), p95: percentile(.95), p99: percentile(.99), max: sorted.at(-1) };
}

function latency(rows: Recovery[], key: "latency" | "completionMs" = "latency") {
  return distribution(rows.map(r => r[key]));
}

function resources(rows: Sample[], extra: Metric[]) {
  return Object.fromEntries([...numeric, ...extra].map(key => {
    const values = rows.map(row => row[key]);
    if (!values.every(Number.isFinite)) return [key, null];
    let min = Infinity, max = -Infinity;
    for (const value of values) { min = Math.min(value, min); max = Math.max(value, max); }
    return [key, { first: values[0], last: values.at(-1), min, max }];
  }));
}

function slope(rows: Sample[], key: "daemonRss" | "rss" | "samplerRss" = "daemonRss") {
  if (rows.length < 2) return null;
  const mean = rows.reduce((n, row) => n + row.ms, 0) / rows.length;
  const covariance = rows.reduce((n, row) => n + (row.ms - mean) * row[key], 0);
  const variance = rows.reduce((n, row) => n + (row.ms - mean) ** 2, 0);
  return variance ? Number((covariance / variance * 3600000 / 1024).toFixed(3)) : null;
}

async function summarize(file: string) {
  const rows = (await Bun.file(file).text()).trim().split("\n").map(line => JSON.parse(line));
  const [start, baseline] = rows, done = rows.at(-1);
  const active: Sample[] = [], idle: Sample[] = [], recoveries: Recovery[] = [];
  const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const positive = (n: number) => integer(n) && n > 0;
  const timestamp = (s: string) => typeof s === "string" && new Date(s).toISOString() === s;
  if (start?.event !== "start" || done?.event !== "done" || typeof start.real !== "boolean" ||
      !timestamp(start.utc) || !timestamp(done.utc) ||
      rows.some((row, i) => !integer(row.ms) || (i && row.ms < rows[i - 1].ms))) throw Error();
  const environment = { transport: start.real ? "OpenSSH loopback" : "fake SSH",
    started: start.utc, finished: done.utc, elapsedMs: done.ms };
  if (start.lingerMs !== undefined) {
    const { lingerMs } = start;
    const [, live, expired] = rows;
    if (rows.length !== 4 || !positive(lingerMs) || live.event !== "live" || expired.event !== "expired" ||
        !positive(live.offlineMs) || live.offlineMs < Math.floor(lingerMs / 2) || live.offlineMs >= lingerMs ||
        !integer(live.recoveryMs) || live.ms < live.offlineMs + live.recoveryMs ||
        !positive(expired.attempts) || expired.attempts < 2 || !integer(expired.historyMs) ||
        expired.ms < lingerMs + expired.historyMs || expired.executions !== 1) throw Error();
    return { ...environment, lingerMs,
      live: { offlineMs: live.offlineMs, recoveryMs: live.recoveryMs },
      expired: { attempts: expired.attempts, historyMs: expired.historyMs, executions: expired.executions } };
  }
  if (start.rounds !== undefined) {
    const names = ["codex", "cc", "grok", "dsh"];
    const cases = rows.slice(1, -1);
    if (!positive(start.rounds) || !integer(start.period) || typeof start.dshReview !== "boolean" ||
        (start.nativeGrok !== undefined && typeof start.nativeGrok !== "boolean") ||
        cases.length !== start.rounds * names.length || done.rounds !== start.rounds || done.passed !== cases.length ||
        done.ms < (done.rounds - 1) * start.period * 1000) throw Error();
    for (const [i, item] of cases.entries()) {
      if (item.event !== "case" || item.backend !== names[i % names.length] || item.round !== 1 + Math.floor(i / names.length) ||
          !positive(item.elapsedMs) || !positive(item.checks) || !positive(item.maxRss) ||
          item.elapsedMs > item.ms - (cases[i - 1]?.ms ?? 0) ||
          item.ms - item.elapsedMs + 1 < (item.round - 1) * start.period * 1000 ||
          item.remaining !== 0 || item.ok !== true) throw Error();
    }
    const backends = Object.fromEntries(names.map(name => {
      const group = cases.filter(c => c.backend === name);
      return [name, { checks: group.reduce((n, c) => n + c.checks, 0),
        elapsedMs: distribution(group.map(c => c.elapsedMs)), maxRssBytes: distribution(group.map(c => c.maxRss)) }];
    }));
    return { ...environment, rounds: start.rounds, periodSeconds: start.period,
      dshReview: start.dshReview, nativeGrok: start.nativeGrok === true, passed: done.passed, backends };
  }
  if (baseline?.event !== "baseline" || ![undefined, 2, 3, 4, 5].includes(start.format) ||
      (start.format >= 4 && !positive(start.spoolBytes)) ||
      (start.format === 5 && typeof start.scheduler !== "boolean") ||
      (start.approvalMs !== undefined &&
        (start.format !== 5 || !integer(start.approvalMs) || start.approvalMs > 3000)) ||
      (start.watchAuth !== undefined && typeof start.watchAuth !== "boolean") ||
      (start.watchAuth && !(start.native && start.real && start.approvalMs)) ||
      (start.native !== undefined && typeof start.native !== "boolean") ||
      (start.native && (start.workers !== 2 || !start.format)) ||
      ![start.duration, start.workers, start.turns, start.interval].every(positive) ||
      done.ms < start.duration * 1000) throw Error();
  const pair = start.native ? ["codex", "cc"] : ["grok", "dsh"];
  const replayWindow = start.format >= 4 ? {
    capacityPerInstance: start.spoolBytes, maxPerInstance: 0, advancedSamples: 0, outputLines: 0, unavailableLines: 0,
  } : undefined;
  const hasDisk = start.format >= 3;
  const hasScheduler = start.format === 5 && start.scheduler;
  const extra = start.format === 5 ? [...observer, ...(hasScheduler ? scheduler : [])] : [];
  const metrics: Metric[] = numeric.filter(k => {
    if (k === "temporary") return start.format || k in baseline;
    return hasDisk || !disk.some(name => name === k);
  });
  metrics.push(...extra);
  const sampled = (row: Sample) => metrics.every(k => integer(row[k])) && row.daemonRss && row.daemonFds &&
    (start.format !== 5 || (row.samplerRss && row.samplerFds)) &&
    (!hasDisk || disk.reduce((n, key) => n + row[key], row.dbBytes) <= row.bytes) &&
    (!replayWindow || ([row.maxReplay, row.baseSeq, row.outSeq].every(integer) &&
      row.maxReplay <= replayWindow.capacityPerInstance && row.maxReplay <= row.replay &&
      row.replay <= row.maxReplay * row.instances && row.baseSeq <= row.outSeq &&
      row.outSeq - row.baseSeq <= row.replay && (row.outSeq === row.baseSeq) === !row.replay &&
      (row.instances > 0 || row.outSeq === 0)));
  const cleared = (row: Sample) => !row.instances && !row.closing && !row.replay && !row.ssh &&
    !row.temporary && !row.zombies && !row.orphans && row.children === baseline.children;
  if (!sampled(baseline) || !cleared(baseline) || [baseline.opened, baseline.completed, baseline.executions,
    baseline.cuts, baseline.recovered, baseline.cycles].some(n => n !== 0)) throw Error();
  const lanes = new Set<number>();
  let previousSample = baseline;
  let turn = 0;
  for (const row of rows.slice(2, -1)) {
    if (row.event === "recovered") {
      const waited = start.approvalMs && row.backend !== "codex";
      if (waited ? !integer(row.approvalWaitMs) || row.approvalWaitMs < start.approvalMs ||
          row.approvalWaitMs + row.completionMs > row.ms - previousSample.ms + 2 : row.approvalWaitMs !== undefined) throw Error();
      if (start.watchAuth && row.backend === "cc" ? !positive(row.probes) || row.probes > (turn ? 1 : 2)
        : row.probes !== undefined) throw Error();
      if (!integer(row.index) || row.index >= start.workers || lanes.has(row.index) || !integer(row.latency) ||
          row.backend !== pair[(row.index + idle.length) % 2] ||
          (start.format && (!positive(row.attempts) || !integer(row.completionMs) || row.completionMs < row.latency))) throw Error();
      lanes.add(row.index);
      recoveries.push(row);
      continue;
    }
    if ((start.approvalMs !== undefined || row.sshWorker !== undefined || row.sshHelper !== undefined) &&
        (row.sshWorker !== row.ssh || row.sshHelper !== 0)) throw Error();
    if (!sampled(row) || row.opened !== (idle.length + 1) * start.workers ||
        row.completed !== recoveries.length || row.completed !== row.executions ||
        row.completed !== row.cuts || row.completed !== row.recovered) throw Error();
    if ((start.format === 5 && row.procRetries < previousSample.procRetries) ||
        (hasScheduler && scheduler.some(k => row[k] < previousSample[k]))) throw Error();
    previousSample = row;
    if (row.event === "active") {
      if (++turn > start.turns || row.cycles !== idle.length || lanes.size !== start.workers ||
          row.instances !== start.workers || row.ssh !== (start.real ? start.workers : 0)) throw Error();
      if (replayWindow) {
        // Each cycle has fresh instances. Count observed prefix advances,
        // not an assumed number of SQLite trim operations between samples.
        const previous = turn === 1 ? baseline : active.at(-1)!;
        if (row.baseSeq < previous.baseSeq || row.outSeq < previous.outSeq) throw Error();
        replayWindow.maxPerInstance = Math.max(replayWindow.maxPerInstance, row.maxReplay);
        replayWindow.advancedSamples += Number(row.baseSeq > previous.baseSeq);
        replayWindow.outputLines += row.outSeq - previous.outSeq;
        replayWindow.unavailableLines += row.baseSeq - previous.baseSeq;
      }
      lanes.clear();
      active.push(row);
    } else if (row.event === "idle") {
      if (!cleared(row) || !turn || (row !== rows.at(-2) && turn !== start.turns) ||
          row.cycles !== idle.length + 1 || lanes.size) throw Error();
      turn = 0;
      idle.push(row);
    } else throw Error();
  }
  if (!active.length || !idle.length || rows.at(-2)?.event !== "idle" ||
      done.cycles !== idle.length || done.opened !== idle.length * start.workers ||
      [done.cuts, done.recovered, done.completed, done.executions].some(n => n !== recoveries.length)) throw Error();
  // Use the monotonic clock. Fold final cleanup into the last planned hour.
  const hours = Math.ceil(start.duration / 3600);
  const byHour = <T extends { ms: number }>(samples: T[]) => {
    const groups = new Map<number, T[]>();
    for (const sample of samples) {
      const hour = Math.min(hours, 1 + Math.floor(sample.ms / 3600000));
      if (!groups.has(hour)) groups.set(hour, []);
      groups.get(hour)!.push(sample);
    }
    return groups;
  };
  const activeHours = byHour(active), idleHours = byHour(idle);
  const sampling = {
    firstActiveMs: active[0]!.ms, lastActiveMs: active.at(-1)!.ms,
    finishMs: done.ms - active.at(-1)!.ms,
    intervalsMs: distribution(active.slice(1).map((row, i) => row.ms - active[i]!.ms)),
  };
  // Configured intervals are at most one minute. Reject any full hour
  // without a completed workload, including startup and final cleanup.
  if (Math.max(sampling.firstActiveMs, sampling.finishMs, sampling.intervalsMs.max ?? 0) >= 3600000) throw Error();
  const hourly = [...byHour(recoveries)].map(([hour, recovered]) => {
    const active = activeHours.get(hour) ?? [], idle = idleHours.get(hour) ?? [];
    return { hour, recovered: recovered.length, p95Ms: latency(recovered).p95, idleSamples: idle.length,
      activeDaemonKiB: distribution(active.map(s => s.daemonRss)).p50 ?? null,
      activeTreeKiB: distribution(active.map(s => s.rss)).p50 ?? null,
      idleDaemonKiB: distribution(idle.map(s => s.daemonRss)).p50 ?? null };
  });
  const counters = { workers: start.workers, turns: start.turns, intervalMs: start.interval, cycles: idle.length, sessions: Number(done.opened),
    turnsPerWorker: active.length, cuts: Number(done.cuts), recovered: Number(done.recovered), executions: Number(done.executions) };
  return {
    ...environment, ...counters, native: start.native === true, sampling, replayWindow,
    approvalWait: start.approvalMs ? { requestedMs: start.approvalMs,
      actualMs: distribution(recoveries.flatMap(r => r.approvalWaitMs === undefined ? [] : [r.approvalWaitMs])) } : undefined,
    statusProbes: start.watchAuth ? recoveries.reduce((count, row) => count + (row.probes ?? 0), 0) : undefined,
    attempts: start.format ? recoveries.reduce((n, r) => n + r.attempts, 0) : null,
    completionMs: start.format ? latency(recoveries, "completionMs") : null,
    latencyMs: { all: latency(recoveries), ...Object.fromEntries(pair.map(name =>
      [name, latency(recoveries.filter(r => r.backend === name))])) },
    attemptsByBackend: start.format ? Object.fromEntries(pair.map(name => [name,
      recoveries.filter(r => r.backend === name).reduce((n, r) => n + r.attempts, 0)])) : null,
    baseline: Object.fromEntries(metrics.map(key => [key, baseline[key]])), active: resources(active, extra), idle: resources(idle, extra), hourly,
    daemonMainThread: hasScheduler ? { cpuUs: previousSample.daemonCpuUs - baseline.daemonCpuUs,
      waitUs: previousSample.daemonWaitUs - baseline.daemonWaitUs } : undefined,
    activeSamplerMiBPerHour: start.format === 5 ? { all: slope(active, "samplerRss"),
      secondHalf: slope(active.filter(r => r.ms >= done.ms / 2), "samplerRss") } : undefined,
    activeDaemonMiBPerHour: { all: slope(active), secondHalf: slope(active.filter(r => r.ms >= done.ms / 2)) },
    activeTreeMiBPerHour: { all: slope(active, "rss"), secondHalf: slope(active.filter(r => r.ms >= done.ms / 2), "rss") },
    idleDaemonMiBPerHour: { all: slope(idle), secondHalf: slope(idle.filter(r => r.ms >= done.ms / 2)) },
  };
}

try {
  if (Bun.argv.length !== 3) throw Error();
  console.log(JSON.stringify(await summarize(Bun.argv[2]!), null, 2));
} catch {
  console.error("Expected one complete, consistent soak, outage or adapter JSONL file.");
  process.exitCode = 1;
}
