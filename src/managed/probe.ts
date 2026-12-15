import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { ClientApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { requireDsh } from "../dsh/account";
import { prepare } from "../dsh/profile";
import { requireGrok } from "../grok/capabilities";
import { parseVersion } from "../compatibility";

// Exercise the actual binary with an empty HOME and no model prompts.
export async function checkWorkerAcp(backend: "grok" | "dsh", bin: string) {
  const home = mkdtempSync(join(tmpdir(), backend + "-probe-"));
  try {
    const env = { HOME: home, PATH: process.env.PATH };
    const dsh = backend === "dsh" ? await prepare(home, env, bin) : undefined;
    if (dsh?.reason || (dsh && !dsh.autoReview)) throw new Error("DSH restricted profile or official Auto Review unavailable");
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
      connection.close();
      return dsh?.version ?? parseVersion(reply._meta?.agentVersion);
    } finally {
      clearTimeout(timeout);
      child.kill("SIGKILL");
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
}
