import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Best effort diagnostics only. Never dump /proc, command lines, or errors.
export function pressure(proc = "/proc") {
  function value(file: string, pattern: RegExp) {
    try {
      const match = readFileSync(proc + "/" + file, "utf8").match(pattern);
      if (match) return Number(match[1]);
    } catch { /* PSI and some procfs entries may be unavailable. */ }
  }
  return {
    load1: value("loadavg", /^([\d.]+) /),
    availableKiB: value("meminfo", /^MemAvailable:\s+(\d+) kB/m),
    cpuSome10: value("pressure/cpu", /^some avg10=([\d.]+) /m),
    ioSome10: value("pressure/io", /^some avg10=([\d.]+) /m),
    ioFull10: value("pressure/io", /^full avg10=([\d.]+) /m),
  };
}

// Linux can revoke access to /proc/<pid>/fd before the exiting task
// disappears from its parent's children list. Discard the partial snapshot.
// A persistently unreadable process must still fail the run.
export async function readProcessTree<T>(sample: () => T, retry: () => void) {
  try {
    return sample();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    retry();
    await delay(10);
    return sample();
  }
}

export function cleanupState(daemon: number, seen: Map<number, string>, proc = "/proc") {
  return processTree(daemon, seen, proc);
}

// Track only descendants we have observed. A surviving PID after reparenting
// counts only when its kernel start time still matches. Never signal by PID.
function processTree(daemon: number, seen: Map<number, string>, proc: string,
  measure?: (pid: number, stat: string, kb: number, count: number) => void) {
  let children = 0, orphans = 0, zombies = 0, daemonRss = 0, daemonFds = 0;
  const current = new Set<number>();
  function sample(pid: number, orphan = false) {
    if (current.has(pid)) return;
    const path = proc + "/" + pid;
    try {
      const stat = readFileSync(path + "/stat", "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (orphan && seen.get(pid) !== fields[19]) return;
      current.add(pid);
      seen.set(pid, fields[19]!);
      if (pid !== process.pid) {
        children++;
        if (orphan) orphans++;
        // An unreaped task has already released its address space and file
        // table. Linux denies access to its fd directory until it vanishes.
        if (fields[0] === "Z") {
          zombies++;
          return;
        }
        // During shutdown the kernel can revoke access to fd before a
        // task becomes a zombie. Count it and visit all its children until
        // it disappears. The subsequent idle sample measures every live PID.
        if (pid === daemon || measure) {
          const kb = Number(readFileSync(path + "/status", "utf8").match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
          const count = readdirSync(path + "/fd").length;
          if (pid === daemon) { daemonRss = kb; daemonFds = count; }
          measure?.(pid, stat, kb, count);
        }
      }
      for (const thread of readdirSync(path + "/task")) {
        const file = path + "/task/" + thread + "/children";
        const list = readFileSync(file, "utf8").trim();
        if (list) for (const child of list.split(/\s+/)) sample(Number(child));
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code!)) throw error;
    }
  }
  sample(process.pid);
  for (const pid of seen.keys()) {
    if (!current.has(pid)) sample(pid, true);
    if (!current.has(pid)) seen.delete(pid);
  }
  return { daemonRss, daemonFds, children, orphans, zombies };
}

export function resources(daemon: number, seen: Map<number, string>, proc = "/proc",
  role?: (pid: number) => "worker" | "helper" | undefined) {
  let rss = 0, fds = 0, ssh = 0, sshWorker = 0, sshHelper = 0;
  const state = processTree(daemon, seen, proc, (pid, stat, kb, count) => {
    rss += kb;
    fds += count;
    if (stat.startsWith(pid + " (ssh) ")) {
      ssh++;
      const name = role?.(pid);
      if (name === "worker") sshWorker++;
      if (name === "helper") sshHelper++;
    }
  });
  return { ...state, rss, fds, ssh, sshWorker, sshHelper };
}
