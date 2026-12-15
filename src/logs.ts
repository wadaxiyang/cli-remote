import { appendFileSync, closeSync, constants, openSync, existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import pkg from "../package.json";
import { mkdir } from "./distribution/files";
import { home } from "./platform";

const dir = join(home, ".local/state/cli-remote/logs");
const file = join(dir, "events.jsonl");
export const rotatedLog = file + ".1";
const schema = z.object({
  time: z.iso.datetime(), version: z.string().regex(/^\d+\.\d+\.\d+([-+][\w.-]+)?$/),
  event: z.enum(["init", "unbind", "update", "sync", "rollback", "cleanup", "doctor", "usage",
    "daemon", "channel", "cc", "codex", "grok", "dsh"]),
  result: z.enum(["started", "ok", "failed", "attached", "detached", "closed", "stopped"]),
  reason: z.enum(["ssh", "daemon", "signature", "checksum", "login", "sandbox", "timeout", "runtime", "other"]).optional(),
}).strict();
type Entry = z.infer<typeof schema>;
const limit = 1024 * 1024;

export function category(error: unknown): Entry["reason"] {
  const message = error instanceof Error ? error.message : String(error);
  if (/signature/i.test(message)) return "signature";
  if (/sha-?\d|checksum/i.test(message)) return "checksum";
  if (/sandbox|bwrap|apparmor/i.test(message)) return "sandbox";
  if (/login|sign in/i.test(message)) return "login";
  if (/timeout|timed out/i.test(message)) return "timeout";
  if (/ssh/i.test(message)) return "ssh";
  if (/daemon|cli-remoted/i.test(message)) return "daemon";
  if (/runtime|exec-server/i.test(message)) return "runtime";
  return "other";
}

// Store only bounded, typed metadata. Never persist argv, stderr or ACP frames.
export function logEvent(event: string, result: Entry["result"], reason?: Entry["reason"]) {
  try {
    const row = schema.safeParse({ time: new Date().toISOString(), version: pkg.version, event, result, reason });
    if (!row.success) return;
    mkdir(dir);
    if (existsSync(file) && lstatSync(file).size >= limit) renameSync(file, rotatedLog);
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { appendFileSync(fd, JSON.stringify(row.data) + "\n"); } finally { closeSync(fd); }
  } catch { /* A full or read-only disk must not interrupt an agent. */ }
}

export function logs(args: string[]) {
  let n = 50, json = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--json") json = true;
    else if (flag === "--lines" && /^\d+$/.test(args[0] ?? "")) n = Number(args.shift());
    else throw new Error("usage: cli-remote logs [--lines 1..1000] [--json]");
  }
  if (n < 1 || n > 1000) throw new Error("expected --lines 1..1000");
  const rows: Entry[] = [];
  for (const path of [rotatedLog, file]) {
    if (!existsSync(path)) continue;
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > limit * 2) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const item = schema.safeParse(JSON.parse(line));
        if (item.success) rows.push(item.data);
      } catch { /* skip partial records */ }
    }
  }
  const tail = rows.slice(-n);
  if (json) console.log(JSON.stringify(tail));
  else if (!tail.length) console.log("No cli-remote events recorded.");
  else for (const row of tail) console.log([row.time, row.version, row.event, row.result, row.reason].filter(Boolean).join("  "));
}
