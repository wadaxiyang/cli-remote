import { lstatSync, readdirSync, readFileSync } from "node:fs";

// A detached launcher may exit before its helpers. Verify membership in the
// original process group AND session, and retain kernel start times instead
// of reusing a bare PID after it has been reaped.
function memberStart(pid: number, group: number) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] !== "Z" && Number(fields[2]) === group && Number(fields[3]) === group) return fields[19];
  } catch { /* Absent or unreadable. */ }
}

export function remainingGroup(group: number) {
  if (process.platform !== "linux" || group <= 1) return;
  try {
    // Never adopt a replacement leader. Most commands leave no group, in
    // which case no enumeration of process metadata is necessary.
    if (!process.kill(-group, 0) || lstatSync("/proc/" + group, { throwIfNoEntry: false })) return;
    const members = new Map<number, string>();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const start = memberStart(Number(name), group);
      if (start) members.set(Number(name), start);
    }
    if (members.size) return members;
  } catch { /* The group is gone or cannot be verified. */ }
}

export function sameGroup(group: number, members: Map<number, string>) {
  for (const [pid, start] of members) if (memberStart(pid, group) === start) return true;
  return false;
}

// After the leader exits, a pipe can stay open in an inherited helper.
// Use the caller's existing shutdown deadline, even after a slow exit.
export async function reapHelpers(group: number, members: Map<number, string>, deadline: number) {
  if (!sameGroup(group, members)) return;
  try { process.kill(-group, "SIGTERM"); } catch {}
  while (sameGroup(group, members) && performance.now() < deadline) await Bun.sleep(15);
  if (sameGroup(group, members)) try { process.kill(-group, "SIGKILL"); } catch {}
  while (sameGroup(group, members) && performance.now() < deadline + 500) await Bun.sleep(15);
}
