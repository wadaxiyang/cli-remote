import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from "node:fs";
import { openIndex, importWorker } from "./index.mjs";
import { collect } from "./sync.mjs";
import { openAuth } from "./auth.mjs";
import { web } from "./server.mjs";

process.umask(0o077);
const [action, arg, node, ...rest] = process.argv.slice(2);
const usage = "node main.mjs sync <SSH-alias> [absolute-Paseo-node-path] | serve [port] | link [local-port]";
try {
  const ctx = openIndex(homedir());
  const state = join(ctx.dir, "listener.json");
  if (rest.length || (action !== "sync" && node)) throw Error(usage);
  if (action === "sync" && arg) {
    console.log(importWorker(ctx, collect(arg, node)));
    ctx.db.close();
  } else if (action === "serve") {
    const port = Number(arg ?? 8787);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error(usage);
    const auth = openAuth(ctx);
    const server = web(ctx, auth);
    server.on("error", () => {
      console.error("Cannot listen on loopback");
      process.exitCode = 1;
    });
    server.listen(port, "127.0.0.1", () => {
      mkdirSync(join(ctx.dir, "auto"), { recursive: true, mode: 0o700 });
      const tmp = state + "." + process.pid;
      writeFileSync(tmp, JSON.stringify({ port, pid: process.pid }), {
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tmp, state);
      console.log("cli-remote Web on http://127.0.0.1:" + port + "/");
      if (auth.mode() === "guest") console.log("Local users can read history until you set a password.");
      if (auth.mode() !== "login")
        console.log("Run cli-remote web passwd on the center to set your Web account.");
    });
    function stop() {
      try {
        if (JSON.parse(readFileSync(state)).pid === process.pid) rmSync(state);
      } catch {}
      server.close(() => ctx.db.close());
    }
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } else if (action === "link") {
    const { port } = JSON.parse(readFileSync(state));
    const local = Number(arg ?? port);
    if (!Number.isInteger(local) || local < 1 || local > 65535) throw Error(usage);
    console.log("http://127.0.0.1:" + local + "/");
    ctx.db.close();
  } else throw Error(usage);
} catch (error) {
  console.error(
    error.message === usage
      ? usage
      : "History Web failed. Check the center, private index, access file, listener or worker binding.",
  );
  process.exitCode = 1;
}
