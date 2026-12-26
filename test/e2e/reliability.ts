import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ask, waitDaemon } from "../../src/daemon";
import { quote, type InstanceInfo } from "../../src/wire";
import { binary, client, entry } from "./client";
import { ownedChild, ownerKey } from "./lab-entry";
import { loopback } from "./loopback";
import { installWorkerAgent } from "./worker-fixture";
import { faultTransport, until } from "./transport";

// Keep the daemon in the fixture's process tree. No systemd, shared mux,
// real logins, user ssh configuration, inherited API keys or release updates.
export async function laboratory(real: boolean, limits: { CLI_REMOTE_SPOOL_BYTES?: string; CLI_REMOTE_LINGER_MS?: string } = {}, multiplex = false) {
  const dir = mkdtempSync(join(tmpdir(), "cr-lab-"));
  const center = join(dir, "center"), state = join(center, ".cli-remote");
  const path = process.env.PATH!;
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  let daemon: Bun.Subprocess | undefined;
  const peers = new Set<ReturnType<typeof client>>();
  async function close() {
    try {
      const results = await Promise.allSettled([...peers].map(p => p.close()));
      peers.clear();
      if (daemon && daemon.exitCode === null) {
        daemon.kill();
        await daemon.exited;
      }
      const failed = results.find(r => r.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      try { await ssh?.stop(); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    }
  }
  try {
    for (const backend of ["grok", "dsh"] as const) installWorkerAgent(center, backend);
    writeFileSync(join(center, "unique"), "");
    mkdirSync(join(center, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(center, ".config/cli-remote/machine.json"), '{"role":"center"}');
    let daemonEntry = entry;
    if (process.platform === "linux" && !binary) {
      writeFileSync(join(center, ".lab-owner"), ownerKey(process.pid), { mode: 0o600 });
      daemonEntry = [process.execPath, "--no-env-file", join(import.meta.dir, "lab-entry.ts")];
    }
    writeFileSync(join(center, ".local/bin/cli-remoted"), "#!/bin/sh\nexec " + daemonEntry.map(quote).join(" ") + ' daemon "$@"\n', { mode: 0o700 });
    if (real) ssh = await loopback(dir, center, path, { multiplex, guard: ownedChild });
    const transport = ssh ? ssh.ssh : quote(join(import.meta.dir, "fakessh"));
    const host = ssh ? "127.0.0.1" : "fakehost";
    const status = () => ask<{ pid: number; instances: InstanceInfo[]; closing: number; lingerMs: number }>({ status: true }, state);
    async function start() {
      daemon = Bun.spawn([...daemonEntry, "daemon", "serve"], {
        cwd: center, env: { HOME: center, PATH: path, SHELL: "/bin/bash", CLI_REMOTE_NO_SYSTEMD: "1", ...limits },
        stdio: ["ignore", "ignore", "ignore"],
      });
      await waitDaemon(state);
      if ((await status()).pid !== daemon.pid) throw Error("unexpected daemon");
      return daemon;
    }
    await start();
    function worker(index: number, shared?: string) {
      const home = join(dir, "worker-" + index), work = shared ?? join(home, "project");
      mkdirSync(work, { recursive: true });
      mkdirSync(join(home, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(home, ".config/cli-remote/machine.json"), JSON.stringify({ role: "worker", lazy: true, host }));
      const link = faultTransport(home, transport);
      const env = { HOME: home, PATH: path, TMPDIR: home, XDG_STATE_HOME: join(dir, "shared-state"), SHELL: "/bin/bash", CLI_REMOTE_HOST: host,
        CLI_REMOTE_DOWNLOAD: "ssh", CLI_REMOTE_SSH: link.wrapper, FAKE_HOST_HOME: center };
      const control = (name: string, enabled: boolean) => {
        const file = join(home, name);
        if (enabled) writeFileSync(file, "");
        else rmSync(file, { force: true });
      };
      const connection = () => {
        const dir = join(home, ".local/state/cli-remote/connections");
        if (!existsSync(dir)) return;
        for (const file of readdirSync(dir)) {
          if (!file.endsWith(".json")) continue;
          const info = JSON.parse(readFileSync(join(dir, file), "utf8"));
          return info;
        }
      };
      async function cut(offline = false) {
        if (connection()?.state !== "connected") throw Error("expected connected transport");
        // A busy observer can miss a short-lived reconnecting state. Hold
        // the fault until the worker has actually reported the disconnect.
        control("offline", true);
        try {
          await link.cut();
          await until("disconnect", () => connection()?.state === "reconnecting");
        } finally { if (!offline) control("offline", false); }
      }
      async function open(backend: "grok" | "dsh" | "codex" | "cc", approve: Parameters<typeof client>[3] = true) {
        control("project-only", backend === "cc");
        const peer = client(backend, work, env, approve, backend === "codex" || backend === "cc" ? ["--daemon"] : ["--mode", "manual"]);
        peers.add(peer);
        await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        return { ...peer, close: async () => { peers.delete(peer); await peer.close(); } };
      }
      return { home, work, env, open, cut, connection, attachmentPid: link.pid, cutAttachment: link.cut,
        offline: () => control("offline", true), online: () => control("offline", false) };
    }
    return { dir, center, state, worker, status, close, start, loopback: ssh, stopMaster: ssh?.stopMaster, exited: () => daemon!.exited, crash: async () => {
      daemon!.kill("SIGKILL");
      await daemon!.exited;
    } };
  } catch (error) {
    await close();
    throw error;
  }
}
