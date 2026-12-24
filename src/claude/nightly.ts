import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { workspace } from "../../history-web/workspace.mjs";
import { machine } from "../machine";
import { agentTarget } from "../managed/paths";
import { home, nodeId } from "../platform";
import type { Report } from "../usage/report";
import { prepareScope } from "./runtime";
import { lockedLaunch } from "./writer";

const percent = z.int().min(0).max(100);
const schema = z
  .object({
    center: z.uuidv4(),
    task: z.uuidv4(),
    directory: z.string().min(1).max(4096).optional(),
    directoryId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    search: z.boolean().optional(),
    resume: z.uuidv4().nullable(),
    prompts: z.array(z.string().trim().min(1).max(16000)).min(1).max(12),
    model: z.enum(["sonnet", "opus", "haiku"]),
    minutes: z.int().min(1).max(120),
    fiveHour: percent,
    weekly: percent,
    pauseBusy: z.boolean(),
    deadline: z.int().positive().nullable(),
  })
  .strict()
  .refine((job) => !!job.directory === !!job.directoryId);
type Job = z.infer<typeof schema>;

function privateDir(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || realpathSync(path) !== path || st.uid !== process.getuid!() || st.mode & 0o077)
    throw Error("invalid task directory");
  return path;
}

function launch(job: Job, session: string, resume: boolean, base: NodeJS.ProcessEnv) {
  const { binary, env, runtime } = agentTarget("cc", base);
  if (!binary || machine()?.role !== "center" || nodeId() !== job.center) throw Error("invalid center");
  const root = privateDir(join(home, ".cli-remote/nightly", job.center));
  const folder = job.directory ? workspace(home, job.directory) : undefined;
  if (job.directory && (!folder || folder.id !== job.directoryId)) throw Error("task directory changed");
  const cwd = folder?.path ?? privateDir(join(root, job.task));
  // Ownership is outside the writable task directory, including for ordinary (non-namespace) installs.
  const config = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
  const scope = createHash("sha256")
    .update(JSON.stringify(["nightly", job.center, job.task, runtime?.id, config, ...(folder ? [folder.id] : [])]))
    .digest("hex");
  const owner = join(privateDir(join(root, "owners")), session);
  if (resume) {
    const history = join(config, "projects", scope, session + ".jsonl");
    const st = lstatSync(history);
    if (!st.isFile() || !st.size || realpathSync(history) !== history) throw Error("missing session");
    if (!lstatSync(owner).isFile() || readFileSync(owner, "utf8") !== scope) throw Error("unknown session");
  } else writeFileSync(owner, scope, { flag: "wx", mode: 0o600 });

  const tools = "Read,Glob,Grep,Edit,Write" + (job.search ? ",WebSearch,WebFetch" : "");
  const args = [
    "-p",
    "--output-format",
    "json",
    "--safe-mode",
    "--restricted",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--tools",
    tools,
    "--allowedTools",
    tools,
    "--settings",
    '{"disableAllHooks":true}',
    "--model",
    job.model,
    resume ? "--resume" : "--session-id",
    session,
  ];
  let childEnv: NodeJS.ProcessEnv = { ...env, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PROJECT_DIR_NAME: scope };
  if (runtime) {
    const isolated = prepareScope(runtime, scope, args);
    childEnv = { ...isolated, CLAUDE_CODE_PROJECT_DIR_NAME: scope, CLI_REMOTE_CC_NIGHTLY: "1" };
    // An older launcher must reject this operation rather than run in a disposable /work.
    args.unshift("--cli-remote-nightly");
  }
  return { ...lockedLaunch(home, session, binary, args), cwd, env: childEnv };
}

function turn(spec: ReturnType<typeof launch>, prompt: string, session: string, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const stop = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    };
    signal.addEventListener("abort", stop, { once: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      if ((bytes += chunk.length) > 1024 * 1024) stop();
      else chunks.push(chunk);
    });
    child.once("error", reject).once("close", (code) => {
      signal.removeEventListener("abort", stop);
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString());
        if (
          code === 0 &&
          data.type === "result" &&
          data.subtype === "success" &&
          !data.is_error &&
          data.session_id === session &&
          typeof data.result === "string" &&
          !data.permission_denials?.length
        )
          return resolve(data.result);
      } catch {}
      reject(Error("Claude task failed"));
    });
    child.stdin.on("error", () => {}).end(prompt);
  });
}

export async function runNightly(
  input: unknown,
  controller: AbortController,
  base: NodeJS.ProcessEnv,
  quota: () => Promise<Report>,
  busy: () => boolean,
  emit: (event: object) => void,
) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) return { blocked: "invalid" };
  const job = parsed.data,
    session = job.resume ?? randomUUID();
  const timer = setTimeout(() => controller.abort("timeout"), job.minutes * 60_000);
  let started = false;
  try {
    if (job.center !== nodeId() || machine()?.role !== "center") return { blocked: "invalid" };
    for (const [i, prompt] of job.prompts.entries()) {
      if (job.pauseBusy && busy()) return { blocked: "busy" };
      const report = await quota();
      controller.signal.throwIfAborted();
      if (report.status !== "available" || report.staleReason) return { blocked: "usage" };
      for (const [id, floor] of [
        ["five_hour", job.fiveHour],
        ["seven_day", job.weekly],
      ] as const) {
        const window = report.windows.find((w) => w.id === id);
        if (!window) return { blocked: "usage" };
        if (window.remainingPct <= floor) return { blocked: "quota" };
      }
      if (report.windows.some((w) => w.id === "seven_day_" + job.model && w.remainingPct <= job.weekly))
        return { blocked: "quota" };
      if (job.pauseBusy && busy()) return { blocked: "busy" };
      if (!started && job.deadline && Date.now() >= job.deadline) return { blocked: "window" };
      const spec = launch(job, session, !!job.resume || i > 0, base);
      if (!started) emit({ started: true });
      started = true;
      const result = await turn(spec, prompt, session, controller.signal);
      controller.signal.throwIfAborted();
      emit({ result });
    }
    return { session };
  } catch {
    return { failed: controller.signal.aborted ? controller.signal.reason : started ? "claude" : "runtime" };
  } finally {
    clearTimeout(timer);
  }
}
