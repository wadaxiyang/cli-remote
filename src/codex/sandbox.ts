import { allowedMode, type CodexMode } from "./permissions";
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

// The authenticated exec-server and account are already verified by serve().
// Never send command/exec to the center: that RPC has no worker environment.
// Only run the fixed local echo probe. No model turn or project command.
export function checkPermissions(requirements: unknown, mode?: CodexMode) {
  const full = mode === "full-access";
  let failure: string | undefined;
  try { checkSandbox(); } catch (error) {
    failure = (error as Error).message;
    console.log("worker sandbox: failed");
    console.error(full ? "cli-remote: warning:" : "cli-remote:", failure);
  }
  const allowed = allowedMode(requirements, "full-access");
  let direct = false;
  if (allowed) {
    try {
      const test = Bun.spawnSync(["/bin/echo", "cli-remote-ok"], {
        env: {}, stdin: "ignore", timeout: 3000,
      });
      direct = test.success && test.stdout.toString().trim() === "cli-remote-ok";
    } catch { /* report a failed worker probe */ }
  }
  console.log("worker full access:", !allowed ? "policy unavailable or restricted" : direct ? "ok" : "worker command failed");
  console.log("worker mode:", mode ?? "upstream");
  if (mode && !allowedMode(requirements, mode)) throw new Error("Codex mode not confirmed by center policy: " + mode);
  if (full && !direct) throw new Error("full access worker probe failed");
  if (failure && !full) throw new Error(direct
    ? "worker sandbox failed. For trusted projects only, select Full access in Paseo or pass --full-access (no sandbox or command approvals)."
    : "worker sandbox failed. Check the worker system policy.");
}
