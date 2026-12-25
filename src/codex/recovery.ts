import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { knownCenter, machine } from "../machine";
import { nodeId } from "../platform";
import { Sessions } from "../sessions";
import { codexSsh } from "../ssh";
import { centerGuard, readLine, REMOTE_PATH } from "../wire";

// The per-project secret stays on the worker. Only opaque scoped references
// cross SSH. They cannot attach to a relay or read its replay buffer.
export const owner = z.string().regex(/^[a-f0-9]{64}$/);
export const recoveryRequest = z.object({
  center: z.uuidv4(), worker: z.uuidv4(), owner, confirm: z.uuidv4().optional(),
}).strict();
export type RecoveryRequest = z.infer<typeof recoveryRequest>;
const activity = z.enum(["idle", "running", "approval"]);
export const recoveryReply = z.union([
  z.object({ state: z.enum(["untracked", "absent", "shared", "changed", "released"]) }).strict(),
  z.object({ state: z.literal("connected"), activity: activity.optional() }).strict(),
  z.object({ state: z.literal("detached"), lastActivity: activity.optional(),
    elapsedMs: z.number().nonnegative(), remainingMs: z.number().nonnegative(), confirm: z.uuidv4() }).strict(),
]);
export type RecoveryReply = z.infer<typeof recoveryReply>;

export function recoveryOwner(host: string, id: string, create: boolean) {
  const sessions = new Sessions("codex", host, realpathSync(process.cwd()));
  if (!sessions.owns(id)) throw new Error("Unknown Codex session in this worker project");
  const path = join(sessions.dir, ".recovery-key");
  if (create) {
    try { writeFileSync(path, randomUUID(), { mode: 0o600, flag: "wx" }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.mode & 0o077 || stat.size !== 36) throw new Error("Invalid recovery key");
  const key = z.uuidv4().parse(readFileSync(path, "utf8"));
  return createHmac("sha256", key).update(JSON.stringify(["codex", basename(sessions.dir), id])).digest("hex");
}

export function inputLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    readLine(process.stdin, line => {
      process.stdin.pause();
      if (!line) reject(new Error("Missing recovery input"));
      else resolve(line);
    }, 1024);
  });
}

async function query(host: string, request: RecoveryRequest): Promise<RecoveryReply> {
  const args = codexSsh(host);
  return new Promise((resolve, reject) => {
    const proc = execFile(args[0]!, [...args.slice(1), centerGuard() + REMOTE_PATH + " exec cli-remoted codex-recovery"],
      { timeout: 15000, maxBuffer: 8192, killSignal: "SIGKILL" }, (error, stdout) => {
        try {
          if (!error) return resolve(recoveryReply.parse(JSON.parse(stdout)));
        } catch { /* Never include SSH output or the request in a diagnostic. */ }
        reject(new Error("Cannot verify Codex recovery. Check both CLI versions and the center daemon, then check again."));
      });
    proc.stdin!.on("error", () => {}).end(JSON.stringify(request) + "\n");
  });
}

export async function recoveryCommand(args: string[]) {
  const id = args.shift();
  let release = false, json = false, host: string | undefined;
  const invalid = () => { throw new Error("Usage: cli-remote codex recovery <session-id> [--host <host>] [--release] [--json]"); };
  if (!id || !/^[\w-]{1,160}$/.test(id)) return invalid();
  while (args.length) {
    const flag = args.shift();
    if (flag === "--host" && !host && args.length) host = args.shift();
    else if (flag === "--release" && !release) release = true;
    else if (flag === "--json" && !json) json = true;
    else invalid();
  }
  const m = machine();
  if (m?.role !== "worker" || (host ?? process.env.CLI_REMOTE_HOST ?? m.host) !== m.host)
    throw new Error("Codex recovery requires the original bound worker and center");
  const center = knownCenter(m.host);
  if (!center) throw new Error("Center identity unavailable");
  process.env.CLI_REMOTE_CENTER_ID = center;
  const ref = recoveryOwner(m.host, id, false);
  let confirm: string | undefined;
  if (release) {
    if (process.stdin.isTTY) console.error("Stops the disconnected session, including pending work and approvals. Paste the fresh confirmation code:");
    confirm = z.uuidv4().safeParse(await inputLine()).data;
    if (!confirm || !ref) throw new Error("Preview this session again before release");
  }
  const result: RecoveryReply = ref ? await query(m.host, { worker: nodeId(), center, owner: ref, confirm })
    : { state: "untracked" };
  if (release && result.state !== "released") throw new Error("Session changed or confirmation expired. Preview again.");
  if (json) return console.log(JSON.stringify(result));
  if (result.state === "detached") {
    console.log(`detached for ${Math.floor(result.elapsedMs / 1000)}s, last activity: ${result.lastActivity ?? "unknown"}, retention: ${Math.ceil(result.remainingMs / 1000)}s`);
    console.log("Release can interrupt unfinished work and invalidate approvals. History is kept. To confirm, run the same command with --release and paste this code within 60 seconds:");
    console.log(result.confirm);
  } else if (result.state === "connected") console.log("connected", result.activity ?? "unknown");
  else console.log(result.state);
}
