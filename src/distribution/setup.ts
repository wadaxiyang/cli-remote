import pkg from "../../package.json";
import { localWorker } from "../registry";
import { checkCenter, contact, printStatus, unregister } from "../workers";
import { ask } from "../daemon";
import { runDaemonCli, writeLauncher } from "../daemon-cli";
import { machine, saveMachine, validHost, rememberCenter, verifyCenter, type Machine } from "../machine";
import { standalone } from "../platform";
import { PROTOCOL } from "../wire";
import { commitWorker, selectWorker } from "./release";
import { installRuntime } from "./runtime";
import { updateStages } from "./progress";

async function initCenter() {
  // Repeating init must not restart a running service or interrupt a session.
  const running = await ask<{ protocol: number }>({ version: true }).catch(() => undefined);
  if (running) {
    if (running.protocol !== PROTOCOL) {
      throw new Error("incompatible running daemon; reinstall with cli-remote daemon install when idle");
    }
    await writeLauncher({ replace: false });
  } else {
    if (!Bun.which("systemctl")) process.env.CLI_REMOTE_NO_SYSTEMD = "1";
    if (await runDaemonCli(["install"]) !== 0) throw new Error("could not install cli-remoted");
  }
  saveMachine({ role: "center" });
  await printStatus();
}

export async function syncWorker(m: Extract<Machine, { role: "worker" }>, selected: boolean, bind = false) {
  const previous = machine();
  if (previous?.role === "center") {
    throw new Error("this user serves as a center. Run cli-remote daemon uninstall when idle before switching to worker");
  }
  const progress = bind ? undefined : updateStages(!m.lazy);
  if (!selected) progress?.("release", "Checking the center release");
  if (!selected && standalone) await selectWorker(m.host, false);
  const requireMatch = (version: string) => {
    if (version !== pkg.version) throw new Error("center release changed or worker version differs. Run cli-remote update again");
  };
  let expected = bind ? process.env.CLI_REMOTE_INIT_CENTER : undefined;
  if (!m.lazy) {
    progress?.("runtime", "Checking the Codex runtime");
    const remote = await checkCenter(m.host);
    requireMatch(remote.version);
    if (expected && remote.centerId !== expected)
      throw new Error("center identity changed during setup");
    expected = bind ? remote.centerId : verifyCenter(m.host, remote.centerId);
    await installRuntime(m.host);
  }
  progress?.("verify", "Verifying the center and worker versions");
  const center = await contact(m.host, bind ? localWorker() : undefined, { bind, expected });
  requireMatch(center.version);
  if (!center.centerId) throw new Error("update the center to enable identity verification");
  if (bind) {
    saveMachine({ ...m, centerId: center.centerId });
    rememberCenter(m.host, center.centerId);
    if (previous?.role === "worker" && previous.host !== m.host) {
      await unregister(previous.host, center.centerId);
    }
    await printStatus(false, undefined, center);
  }
  progress?.("activate", "Activating the worker release");
  await commitWorker(m.host);
  if (!bind) {
    // A pre-0.2 worker only stored its SSH alias. Pin the first verified
    // sync for offline listings, without rebinding an update --host override.
    if (previous?.role === "worker" && previous.host === m.host && !previous.centerId) {
      const centerId = verifyCenter(m.host, center.centerId);
      saveMachine({ ...previous, centerId });
      rememberCenter(m.host, centerId);
    }
    progress?.("done", "Sync complete");
    console.log("synced", pkg.version, "from", m.host);
  }
}

export async function init(args: string[], selected: boolean) {
  if (!args.length && process.stdin.isTTY && process.stderr.isTTY) return (await import("./wizard")).wizard();
  if (args.length === 1 && args[0] === "center") return initCenter();
  const usage = "usage: cli-remote init center | cli-remote init worker --host <host> [--lazy]";
  if (args.shift() !== "worker") throw new Error(usage);
  let host: string | undefined, lazy = false;
  while (args.length) {
    const arg = args.shift()!;
    if (!lazy && arg === "--lazy") lazy = true;
    else if (host === undefined && arg === "--host" && args.length) host = args.shift();
    else if (host === undefined && arg.startsWith("--host=")) host = arg.slice(7);
    else throw new Error(usage);
  }
  if (!host) throw new Error(usage);
  await syncWorker({ role: "worker", host: validHost(host), lazy }, selected, true);
}
