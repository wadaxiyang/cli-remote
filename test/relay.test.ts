import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { quote } from "../src/wire";
import { laboratory } from "./e2e/reliability";
import { until } from "./e2e/transport";

test("a closed relay stream cannot leave a worker waiting forever for a peer FIN", async () => {
  const lab = await laboratory(false);
  const gateway = createServer({ allowHalfOpen: true });
  const clients = new Set<Socket>();
  let received = "", ended = false;
  let worker: Bun.Subprocess | undefined;
  try {
    gateway.on("connection", socket => {
      clients.add(socket);
      socket.on("data", chunk => { received += chunk; }).on("end", () => { ended = true; });
    });
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const address = gateway.address();
    if (!address || typeof address === "string") throw Error("missing address");
    writeFileSync(join(lab.center, ".local/bin/codex"), "#!/bin/sh\nexec cat\n", { mode: 0o700 });
    const port = join(lab.dir, "port");
    worker = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { connectRelay } from "./src/relay";
      import { existsSync, writeFileSync } from "node:fs";
      const controller = new AbortController();
      const ssh = ["/bin/sh", "-c", 'HOME="$1" exec sh -c "$2"', "fixture", process.env.CENTER];
      const link = await connectRelay(ssh, { mcp: ${address.port} }, controller.signal, () => process.exit(1));
      writeFileSync(process.env.PORT_FILE, String(link.ports.mcp));
      while (!existsSync(process.env.PORT_FILE + ".done")) await Bun.sleep(10);
      controller.abort();
    `], { cwd: join(import.meta.dir, ".."), env: {
      PATH: process.env.PATH, HOME: lab.dir, CENTER: lab.center, PORT_FILE: port,
    }, stdio: ["ignore", "ignore", "ignore"] });
    await until("relay ready", () => existsSync(port));
    const caller = connect(Number(readFileSync(port)), "127.0.0.1");
    clients.add(caller);
    caller.end("complete");
    await until("forwarded EOF", () => ended);
    expect(received).toBe("complete");
    // The service deliberately holds its write side open. The worker still
    // has to be able to exit, and must not lose the queued data above.
    writeFileSync(port + ".done", "");
    expect(await Promise.race([worker.exited, Bun.sleep(2000).then(() => "blocked")])).toBe(0);
  } finally {
    for (const socket of clients) socket.destroy();
    gateway.close();
    if (worker && worker.exitCode === null && !worker.signalCode) worker.kill();
    await worker?.exited;
    await lab.close();
  }
}, 10000);

for (const fault of ["eof", "terminate", "launcher-exit"]) test("a relay reaps its owned command tree on " + fault, async () => {
  const home = mkdtempSync(join(tmpdir(), "cr-relay-exit-"));
  const ready = join(home, "ready"), done = join(home, "cleanup");
  const stubborn = `
    import { existsSync, writeFileSync } from "node:fs";
    process.on("SIGTERM", () => writeFileSync(process.env.HOME + "/term", ""));
    writeFileSync(process.env.HOME + "/ready", String(process.pid));
    const limit = performance.now() + 6000;
    const check = setInterval(() => {
      if (existsSync(process.env.HOME + "/cleanup") || performance.now() >= limit) process.exit(0);
    }, 10);
  `;
  // The launcher variant exits itself while its helper holds inherited
  // pipes. The helper also has a bounded self-cleanup path on old versions.
  const command = quote(process.execPath) + " --no-env-file -e " + quote(stubborn);
  writeFileSync(join(home, "codex"), "#!/bin/sh\n" + (fault === "launcher-exit"
    ? command + ' &\nwhile ! test -f "$HOME/ready"; do sleep .01; done\nexit 13\n'
    : "exec " + command + "\n"), { mode: 0o700 });
  const relay = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "daemon", "codex-relay"], {
    cwd: home, env: { HOME: home, TMPDIR: home, PATH: home + ":/usr/bin:/bin", CLI_REMOTE_RELAY_KEY: randomBytes(32).toString("hex") },
    stdin: "pipe", stdout: "ignore", stderr: "ignore",
  });
  let pid = 0;
  try {
    await until("relay command", () => existsSync(ready) && Number(readFileSync(ready, "utf8")) > 1);
    pid = Number(readFileSync(ready, "utf8"));
    if (fault === "eof") relay.stdin.end();
    if (fault === "terminate") relay.kill("SIGTERM");
    const result = await Promise.race([relay.exited, Bun.sleep(3000).then(() => "blocked")]);
    expect(result).not.toBe("blocked");
    expect(existsSync(join(home, "term"))).toBeTrue();
    await until("no surviving relay command", () => !existsSync("/proc/" + pid), 300);
  } finally {
    writeFileSync(done, "");
    if (relay.exitCode === null && !relay.signalCode) relay.kill();
    await relay.exited;
    if (pid) await until("fixture cleanup", () => !existsSync("/proc/" + pid));
    rmSync(home, { recursive: true, force: true });
  }
}, 12000);
