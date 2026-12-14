import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { requireGrok } from "../src/grok/capabilities";
import { parseVersion } from "../src/compatibility";

// Initialize the real ACP endpoint without a login, session or model prompt.
const home = mkdtempSync(join(tmpdir(), "grok-probe-"));
const child = spawn(resolve(process.argv[2]), ["agent", "--no-leader", "stdio"], {
  cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"],
});
const timeout = setTimeout(() => child.kill("SIGKILL"), 30000);
try {
  const client = new ClientApp();
  const connection = client.connect(ndJsonStream(Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
  const reply = await connection.agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  requireGrok(reply, home);
  console.log("Grok ACP verified", parseVersion(reply._meta?.agentVersion));
  connection.close();
} finally {
  clearTimeout(timeout);
  child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}
