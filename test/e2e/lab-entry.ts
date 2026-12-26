// Linux source-test entry. The installed daemon must survive its SSH client,
// but a private soak daemon must not outlive the laboratory that owns it.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function ownerKey(pid: number) {
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (fields[0] === "Z" || !fields[19]) throw Error("fixture owner exited");
  return pid + ":" + fields[19];
}

export function ownedChild(command: string[]) {
  return process.platform === "linux"
    ? [process.execPath, "--no-env-file", import.meta.path, "--owned-child", String(process.pid), ...command]
    : command;
}

if (import.meta.main) {
  if (process.argv[2] === "--owned-child") {
    // PR_SET_PDEATHSIG. Recheck the original parent after arming and exec
    // in place so the test still owns the actual foreground SSH process.
    const { dlopen } = await import("bun:ffi");
    const { symbols } = dlopen("libc.so.6", {
      prctl: { args: ["i32", "i32", "i32", "i32", "i32"], returns: "i32" },
      getppid: { args: [], returns: "i32" },
    });
    if (symbols.prctl(1, 15, 0, 0, 0) || String(symbols.getppid()) !== process.argv[3]) process.exit(125);
    const path = Bun.which(process.argv[4]!);
    if (!path) process.exit(127);
    process.execve!(path, [path, ...process.argv.slice(5)], process.env as Record<string, string>);
    process.exit(126);
  }

  if (process.argv[2] === "daemon" && ["attach", "serve"].includes(process.argv[3]!)) {
    // door() can start a detached replacement via selfCmd() / Bun.main.
    // Its immediate parent is short-lived, so follow the original owner.
    const marker = join(process.env.HOME!, ".lab-owner");
    let expected: string;
    try { expected = readFileSync(marker, "utf8"); }
    catch { process.exit(125); }
    const pid = Number(expected.split(":")[0]);
    const alive = () => {
      try { return readFileSync(marker, "utf8") === expected && ownerKey(pid) === expected; }
      catch { return false; }
    };
    if (!alive()) process.exit(125);
    if (process.argv[3] === "serve")
      setInterval(() => { if (!alive()) process.kill(process.pid, "SIGTERM"); }, 250).unref();
  }
  await import("../../src/main");
}
