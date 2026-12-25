import { expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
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
