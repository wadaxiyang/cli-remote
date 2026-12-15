import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { projectScope, type Scope } from "../claude/model-settings";
import { z } from "zod";
import { ask } from "../daemon";
import { machine } from "../machine";
import { rsh } from "../ssh";
import { reasons } from "../usage/cli";
import { reasonSchema } from "../usage/report";
import { CATALOG_MAX_BYTES, REMOTE_PATH } from "../wire";

const choice = z.object({ id: z.string().min(1), label: z.string(), description: z.string().optional() });
const catalog = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"), observedAt: z.iso.datetime(),
    staleReason: z.enum(["timeout", "network", "upstream"]).optional(),
    models: z.array(choice.extend({
      thinkingOptions: z.array(choice), defaultThinkingOptionId: z.string().optional(),
    })).min(1),
    defaultModel: z.string(), defaultMode: z.string().optional(), modes: z.array(choice),
  }),
  z.object({ status: z.enum(["unavailable", "error"]), reason: reasonSchema }),
]);

type Backend = "cc" | "grok";

export async function localCatalog(backend: Backend, refresh: boolean, scope?: Scope) {
  return ask<unknown>({ catalog: backend, refresh, scope }, undefined, 43_000)
    .catch(() => { throw new Error("check cli-remoted on the center"); });
}

async function remoteCatalog(host: string, backend: Backend, refresh: boolean, scope?: Scope) {
  const [command, ...args] = rsh(backend === "cc");
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const proc = execFile(command, [
        ...args, "-o", "BatchMode=yes", "-T", host,
        REMOTE_PATH + " exec cli-remoted " + backend + "-catalog " + (refresh ? "refresh" : "cached"),
      ], { timeout: 47_000, maxBuffer: CATALOG_MAX_BYTES }, (err, output) => err ? reject(err) : resolve(output));
      proc.stdin?.on("error", reject).end(JSON.stringify(scope ?? null) + "\n");
    });
    return JSON.parse(stdout);
  } catch {
    throw new Error("cannot load models over SSH. Check both cli-remote versions and the center daemon.");
  }
}

export async function printCatalog(args: string[], resolveHost: (flag: string | undefined, cc: boolean) => Promise<string>) {
  const backend = args.shift();
  if (backend !== "cc" && backend !== "grok") throw new Error("expected models cc or models grok");
  const title = backend === "cc" ? "Claude Code" : "Grok Build";
  let flag: string | undefined, json = false, refresh = false, global = false, keyOnly = false;
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--refresh") refresh = true;
    else if (backend === "cc" && arg === "--global") global = true;
    else if (backend === "cc" && arg === "--cache-key") keyOnly = true;
    else if (arg === "--json") json = true;
    else if (flag === undefined && (arg === "--host" || arg.startsWith("--host="))) {
      flag = arg === "--host" ? args.shift() : arg.slice(7);
      if (!flag) throw new Error("--host requires a value");
    } else throw new Error("unsupported models argument");
  }
  const host = !flag && machine()?.role === "center" ? undefined : await resolveHost(flag, backend === "cc");
  const scope = backend === "cc" && !global ? await projectScope(host ?? "local", process.cwd()) : undefined;
  if (keyOnly) return console.log(createHash("sha256").update(JSON.stringify(scope ?? null)).digest("hex"));
  const raw = host ? await remoteCatalog(host, backend, refresh, scope) : await localCatalog(backend, refresh, scope);
  const parsed = catalog.safeParse(raw);
  if (!parsed.success) throw new Error("invalid model catalog. Check cli-remote versions and restart cli-remoted.");
  const data = parsed.data;
  if (json) console.log(JSON.stringify(data));
  if (data.status !== "available") {
    if (!json) console.error(title + " ·", reasons[data.reason]);
    process.exitCode = 1;
  } else if (!json) {
    console.log(title + " ·", data.observedAt, data.staleReason ? "STALE · " + reasons[data.staleReason] : "");
    for (const m of data.models) {
      console.log(m.id === data.defaultModel ? "*" : " ", m.id, "·", m.label,
        m.thinkingOptions.map(o => o.id === m.defaultThinkingOptionId ? "[" + o.id + "]" : o.id).join(" "));
    }
  }
}
