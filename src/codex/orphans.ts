import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexBinary } from "../distribution/runtime";

function processInfo(pid: number) {
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), start: fields[19] };
}

export function trackExec(dir: string, pid?: number) {
  if (!pid || process.platform !== "linux") return;
  try {
    const { parent, start } = processInfo(pid);
    if (parent !== process.pid) return;
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid, start, parent }),
      { mode: 0o600, flag: "wx" });
  } catch { /* No marker means cleanup must leave the process alone. */ }
}

// Only reclaim our own private execution endpoint after its client has gone.
// Check the original process start time, executable and exact token-file path
// again immediately before signalling. Never read the token.
export function orphan(dir: string, apply: boolean) {
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
    if (readdirSync(dir).some(name => !["token", "owner.json"].includes(name))) return;
    const file = join(dir, "owner.json");
    if (!lstatSync(file).isFile()) return;
    const { pid, start, parent } = JSON.parse(readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(parent) || parent <= 1 || !start) return;
    const proc = "/proc/" + pid;
    try {
      if (processInfo(pid).start !== start) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
      if (apply) rmSync(dir, { recursive: true });
      return "abandoned endpoint";
    }
    if (readlinkSync(join(proc, "exe")) !== realpathSync(codexBinary())) return;
    const argv = readFileSync(join(proc, "cmdline"), "utf8").split("\0");
    if (argv[1] !== "exec-server" || !argv.includes("--ws-token-file") ||
        argv[argv.indexOf("--ws-token-file") + 1] !== join(dir, "token")) return;
    const info = processInfo(pid);
    if (info.start !== start || info.parent === parent) return;
    if (apply) process.kill(pid, "SIGTERM");
    return "orphan exec-server " + pid;
  } catch { return; }
}
