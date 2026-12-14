import { existsSync } from "node:fs";
import { join } from "node:path";
import { codexBinary, codexEnv } from "../distribution/runtime";

export function sandboxFailure(stderr: string, hasBwrap: boolean) {
  if (!hasBwrap || /bubblewrap is unavailable/i.test(stderr)) {
    return "bubblewrap missing. Reinstall the Codex runtime or ask the administrator for bwrap.";
  }
  const line = stderr.split("\n").find(s => /bwrap:|operation not permitted|permission denied/i.test(s));
  if (line && /permission denied|operation not permitted/i.test(line)) {
    return "Permission denied. Check user namespaces, AppArmor or container restrictions with the administrator. " + line.slice(0, 220);
  }
  return line?.slice(0, 220) || "Codex sandbox command failed. Check the runtime and filesystem execution permissions.";
}

export function checkSandbox() {
  if (process.platform !== "linux") return;
  const bin = codexBinary(), env = codexEnv();
  const result = Bun.spawnSync([bin, "sandbox", "--", "/bin/echo", "cli-remote-ok"], {
    env, stdin: "ignore", timeout: 10_000,
  });
  if (result.exitCode !== 0 || result.stdout.toString().trim() !== "cli-remote-ok") {
    const available = !!Bun.which("bwrap", { PATH: env.PATH }) || existsSync(join(bin, "../../codex-resources/bwrap"));
    const reason = result.signalCode ? "timed out or terminated" : sandboxFailure(result.stderr.toString(), available);
    throw new Error("worker sandbox failed: " + reason);
  }
  console.log("worker sandbox: ok");
}
