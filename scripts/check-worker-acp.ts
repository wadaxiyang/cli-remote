import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { requireDsh } from "../src/dsh/account";
import { prepare } from "../src/dsh/profile";
import { requireGrok } from "../src/grok/capabilities";
import { parseVersion } from "../src/compatibility";

// Initialize the real ACP endpoint without a login, session or model prompt.
const backend = process.argv[2];
if (backend !== "grok" && backend !== "dsh") throw new Error("expected grok or dsh");
const bin = resolve(process.argv[3]);
const home = mkdtempSync(join(tmpdir(), backend + "-probe-"));
try {
  const env = { HOME: home, PATH: process.env.PATH };
  const dsh = backend === "dsh" ? await prepare(home, env, bin) : undefined;
  if (dsh?.reason) throw new Error("DSH restricted profile unavailable");
  const child = spawn(bin, dsh?.args ?? ["agent", "--no-leader", "stdio"], {
    cwd: home, env, stdio: ["pipe", "pipe", "ignore"],
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 30000);
  try {
    const client = new ClientApp();
    const connection = client.connect(ndJsonStream(Writable.toWeb(child.stdin),
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
    const reply = await connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (dsh) requireDsh(reply);
    else requireGrok(reply, home);
    console.log(backend, "ACP verified", dsh?.version ?? parseVersion(reply._meta?.agentVersion));
    connection.close();
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
  }
} finally { rmSync(home, { recursive: true, force: true }); }
