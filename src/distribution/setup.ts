import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";
import { ask } from "../daemon";
import { runDaemonCli, writeLauncher } from "../daemon-cli";
import { machine, saveMachine, validHost, type Machine } from "../machine";
import { standalone } from "../platform";
import { PROTOCOL } from "../wire";
import { dataRoot, fromCenter, mkdir } from "./files";
import { preparePackages, selectWorker } from "./release";
import { installRuntime } from "./runtime";

export function printStatus() {
  const m = machine();
  console.log("role:", m?.role ?? "unconfigured");
  if (m?.role === "worker") {
    console.log("center:", m.host);
    console.log("Codex runtime:", m.lazy ? "on demand" : "sync on update");
  }
}

async function initCenter() {
  await preparePackages();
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
  printStatus();
}

export async function printJsonStatus(host?: string) {
  const m = machine();
  const center = host ? await checkCenter(host) : undefined;
  console.log(JSON.stringify({
    role: m?.role ?? "unconfigured", version: pkg.version,
    host: m?.role === "worker" ? m.host : undefined,
    centerVersion: center?.version,
  }));
}

async function checkCenter(host: string) {
  // Even a fully cached worker must verify the SSH destination before rebinding.
  mkdir(dataRoot);
  const tmp = mkdtempSync(join(dataRoot, ".check-")), file = join(tmp, "center");
  try {
    await fromCenter(host, ["identity"], file, 4096);
    const remote = JSON.parse(readFileSync(file, "utf8"));
    if (remote.role !== "center" || remote.protocol !== PROTOCOL) {
      throw new Error("run cli-remote init center on " + host + " using a compatible version");
    }
    return remote;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export async function syncWorker(m: Extract<Machine, { role: "worker" }>, selected: boolean, bind = false) {
  if (machine()?.role === "center") {
    throw new Error("this user serves as a center. Run cli-remote daemon uninstall when idle before switching to worker");
  }
  if (!selected && standalone) await selectWorker(m.host, false);
  await checkCenter(m.host);
  if (!m.lazy) await installRuntime(m.host);
  if (bind) {
    saveMachine(m);
    printStatus();
  } else console.log("synced", pkg.version, "from", m.host);
}

export async function init(args: string[], selected: boolean) {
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
