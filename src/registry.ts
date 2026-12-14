import { randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import pkg from "../package.json";
import { atomicWrite, centerRoot } from "./distribution/files";
import { machine } from "./machine";
import { home } from "./platform";

const id = z.uuidv4();
const hostnameSchema = z.string().regex(/^[a-zA-Z0-9_.-]{1,255}$/);
const version = z.string().max(64).regex(/^\d+\.\d+\.\d+([+-][\w.-]+)?$/);
export const centerIdentity = z.object({
  role: z.literal("center"), protocol: z.number(), version,
  hostname: hostnameSchema.optional(), centerId: id.optional(), daemon: z.boolean().optional(),
});
const metadata = z.object({
  id, hostname: hostnameSchema, arch: z.enum(["x64", "arm64"]), version,
}).strict();
export type Worker = z.infer<typeof metadata>;
const record = metadata.extend({ lastSeen: z.iso.datetime() });
const dir = join(centerRoot, "workers");
export const localName = () => hostnameSchema.safeParse(hostname()).data ?? "unknown";

// A random per-installation identifier, independent of SSH aliases, hostnames
// and session ownership. Simultaneous first connections must agree on one ID.
export function nodeId() {
  const file = join(home, ".config/cli-remote/node-id");
  if (!existsSync(file)) {
    const tmp = file + "." + randomUUID();
    atomicWrite(tmp, randomUUID() + "\n");
    try { linkSync(tmp, file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    finally { rmSync(tmp, { force: true }); }
  }
  return id.parse(readFileSync(file, "utf8").trim());
}

export function localWorker(): Worker {
  return metadata.parse({ id: nodeId(), hostname: localName(), arch: process.arch, version: pkg.version });
}

export function boundWorker(host: string) {
  const m = machine();
  return m?.role === "worker" && m.host === host ? localWorker() : undefined;
}

// fromCenter allows only simple shell words. Never interpolate the hostname.
export const encodeWorker = (worker: Worker) => Buffer.from(JSON.stringify(worker)).toString("hex");
export function decodeWorker(value: string) {
  if (!/^[0-9a-f]{2,1024}$/.test(value) || value.length % 2) throw new Error("invalid worker metadata");
  return metadata.parse(JSON.parse(Buffer.from(value, "hex").toString()));
}

export function registerWorker(input: unknown) {
  const worker = metadata.parse(input);
  if (machine()?.role !== "center") throw new Error("not a center");
  atomicWrite(join(dir, worker.id + ".json"), JSON.stringify({ ...worker, lastSeen: new Date().toISOString() }) + "\n");
  return worker.id;
}

export function listWorkers() {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith(".json") && id.safeParse(f.slice(0, -5)).success).flatMap(file => {
    try {
      const row = record.parse(JSON.parse(readFileSync(join(dir, file), "utf8")));
      if (file !== row.id + ".json") throw new Error("wrong worker id");
      return [row];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new Error("invalid worker record " + file);
    }
  }).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

export function forgetWorker(value: string) {
  if (!id.safeParse(value).success) throw new Error("expected a full worker ID");
  rmSync(join(dir, value + ".json"), { force: true });
}
