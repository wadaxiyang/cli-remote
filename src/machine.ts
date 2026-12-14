import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { home } from "./platform";
import { atomicWrite } from "./distribution/files";

export type Machine = { role: "center" } | { role: "worker"; host: string; lazy: boolean };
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
    return { role: "worker", host: validHost(m.host), lazy: m.lazy };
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
