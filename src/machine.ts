import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { home } from "./platform";
import { atomicWrite } from "./distribution/files";

export type Machine = { role: "center" } | { role: "worker"; host: string; centerId?: string; lazy: boolean };
const config = join(home, ".config/cli-remote/machine.json");

export function validHost(value: string) {
  if (!value || /^-|[\s\x00-\x1f]/.test(value)) throw new Error("invalid SSH host");
  return value;
}

export function machine(): Machine | undefined {
  if (!existsSync(config)) return;
  const m = JSON.parse(readFileSync(config, "utf8"));
  if (m?.role === "center") return { role: "center" };
  if (m?.role === "worker" && typeof m.host === "string" && typeof m.lazy === "boolean") {
    return { role: "worker", host: validHost(m.host), centerId: z.uuidv4().optional().parse(m.centerId), lazy: m.lazy };
  }
  throw new Error("invalid machine config " + config);
}

export function saveMachine(m: Machine) {
  atomicWrite(config, JSON.stringify(m) + "\n");
}

export function clearWorker() {
  if (machine()?.role !== "worker") throw new Error("this machine is not a worker");
  rmSync(config);
}

export function clearCenter() {
  if (machine()?.role === "center") rmSync(config, { force: true });
}

// Keep offline listings scoped even for a temporary --host. Never promote
// pre-identity histories into a center namespace based on the SSH name alone.
const aliasFile = (host: string) => join(home, ".config/cli-remote/centers", createHash("sha256").update(host).digest("hex"));

export function knownCenter(host: string) {
  const m = machine();
  if (m?.role === "worker" && m.host === host && m.centerId) return m.centerId;
  const file = aliasFile(host);
  if (existsSync(file)) return z.uuidv4().parse(readFileSync(file, "utf8").trim());
}

export function rememberCenter(host: string, id: string) {
  atomicWrite(aliasFile(host), z.uuidv4().parse(id) + "\n");
}

export function verifyCenter(host: string, id: string | undefined) {
  const known = knownCenter(host);
  if (!id || (known && known !== id)) throw new Error("center identity missing or changed. Check SSH and explicitly rebind with cli-remote init worker --host " + host);
  return id;
}
