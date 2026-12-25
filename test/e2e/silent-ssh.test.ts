import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { splitArgs } from "../../src/ssh";
import { quote } from "../../src/wire";
import { laboratory } from "./reliability";
import { until } from "./transport";

// Keep both TCP endpoints open and discard encrypted traffic on just one
// connection. The SSH peers, not the fixture, must detect the outage.
if (process.env.CLI_REMOTE_TEST_SSH === "1") {
  for (const fault of ["both", "stale", "worker to center", "center to worker", "existing master"] as const) {
    const stale = fault === "stale";
    const defaults = fault === "both" && process.env.CLI_REMOTE_TEST_KEEPALIVE === "1";
    const timeout = defaults ? 90_000 : 15_000;
    const label = stale ? " after a stale attachment" : fault === "both" ? "" : " (" + fault + ")";
    test("OpenSSH detects a silent link and recovers the original worker result once" + label, async () => {
      const lab = await laboratory(true);
      const { port, ssh } = lab.loopback!;
      const worker = lab.worker(0), hold = join(worker.work, "hold-result");
      const pairs = new Map<Socket, Socket>();
      let disrupted = false, sawBusy = false;
      let withheld: Socket | undefined;
      let master: Bun.Subprocess | undefined;
      const relay = createServer(client => {
        const server = createConnection(port, "127.0.0.1");
        pairs.set(client, server);
        const close = () => {
          // Simulate a peer that still considers its first connection live.
          // Release it only after the first new SSH attach has been refused.
          if (server === withheld && !server.destroyed) return;
          if (!pairs.delete(client)) return;
          client.destroy();
          server.destroy();
          if (withheld && server !== withheld) {
            sawBusy = true;
            withheld.destroy();
            withheld = undefined;
          }
        };
        client.once("error", close).once("close", close);
        server.once("error", close).once("close", close);
        const forward = () => { if (!client.destroyed && !server.destroyed) client.pipe(server).pipe(client); };
        // Allow for a slow handshake without extending the MCP call's timeout.
        if (disrupted && fault === "both") setTimeout(forward, 2000);
        else forward();
      });
      try {
        await new Promise<void>((resolve, reject) =>
          relay.once("error", reject).listen(0, "127.0.0.1", resolve));
        const address = relay.address();
        if (!address || typeof address === "string") throw Error("missing test listener");
        writeFileSync(hold, "");
        // Keep strict checking against the disposable sshd's actual host key.
        const base = ssh.replace(" -p " + port + " ", " -p " + address.port + " ") +
          " -o HostKeyAlias=[127.0.0.1]:" + port;
        const fast = " -o ServerAliveInterval=1 -o ServerAliveCountMax=2";
        if (fault === "existing master") {
          // The already connected foreground master controls keepalives.
          // Give the new client a much longer interval than this test.
          const path = join(lab.dir, "test-master"), args = splitArgs(base);
          const option = args.indexOf("-S");
          expect(option).toBeGreaterThan(0);
          args[option + 1] = path;
          master = Bun.spawn([...args, ...splitArgs(fast), "-M", "-N", "-o", "ControlPersist=no",
            "-o", "BatchMode=yes", "127.0.0.1"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
          await until("disposable SSH master", () => existsSync(path));
          worker.env.CLI_REMOTE_SSH = args.map(quote).join(" ") + " -o ServerAliveInterval=30";
        } else worker.env.CLI_REMOTE_SSH = base + (defaults ? "" : fast);
        writeFileSync(join(worker.work, "marker"), "worker-result");
        const peer = await worker.open("dsh");
        const { sessionId } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
        const before = (await lab.status()).instances[0]!;
        const request = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "probe-lost" }] }, timeout);
        void request.catch(() => {});
        const log = join(worker.work, "executions");
        await until("worker append", () => existsSync(log));
        expect(pairs.size).toBe(1);
        const [client, server] = pairs.entries().next().value!;
        let lost = 0;
        const cut = performance.now();
        disrupted = true;
        if (stale) withheld = server;
        if (fault !== "center to worker") {
          client.unpipe(server);
          client.on("data", () => { lost++; }).resume();
        }
        if (fault !== "worker to center") {
          server.unpipe(client);
          server.on("data", () => { lost++; }).resume();
        }
        rmSync(hold);
        await until("lost SSH data", () => lost > 0);
        expect(pairs.has(client)).toBeTrue();
        expect((await request).stopReason).toBe("end_turn");
        const elapsed = Math.round(performance.now() - cut);
        if (defaults) console.error("SSH silent link recovery (ms)", elapsed);
        expect(elapsed).toBeGreaterThan(defaults ? 30_000 : 1000);
        expect(pairs.has(client)).toBeFalse();
        expect(sawBusy).toBe(stale);
        if (master) {
          expect(master.exitCode).toBe(255);
          expect(elapsed).toBeLessThan(15_000);
        }
        expect(worker.connection()).toMatchObject({ state: "connected", reconnects: 1 });
        expect((await lab.status()).instances).toMatchObject([{ id: before.id, pid: before.pid }]);
        expect(peer.messages).toEqual(["worker-result"]);
        expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
        expect(readFileSync(log, "utf8")).toBe(worker.work + "\n");
        expect(existsSync(join(before.cwd, "executions"))).toBeFalse();
        await peer.close();
        await until("SSH proxy idle", () => !pairs.size);
      } finally {
        rmSync(hold, { force: true });
        if (master) {
          if (master.exitCode === null && !master.signalCode) master.kill();
          await master.exited;
        }
        for (const [client, server] of pairs) { client.destroy(); server.destroy(); }
        relay.close();
        await lab.close();
      }
    }, timeout + 10000);
  }
}
