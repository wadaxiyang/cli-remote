import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { workerSchema, type Backend, type Connection } from "../shared/settings";

function executable(command: string, path: string) {
  const expanded = command.startsWith("~/") ? join(homedir(), command.slice(2)) : command;
  const paths = isAbsolute(expanded)
    ? [expanded]
    : [...path.split(delimiter), join(homedir(), ".local/bin"), join(homedir(), ".bun/bin")]
        .filter(isAbsolute)
        .map((dir) => join(dir, expanded));
  for (const file of paths) {
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      /* try the next PATH entry */
    }
  }
  throw new Error("Cannot find cli-remote. Set the executable in Settings → Plugins → cli-remote.");
}

export function launch(
  c: Connection,
  backend?: Backend,
  env: ProviderLaunch["env"] = process.env as ProviderLaunch["env"],
): ProviderLaunch {
  const args: string[] = [];
  const childEnv = { ...env };
  if (c.sshCommand) childEnv.CLI_REMOTE_SSH = c.sshCommand;
  if (backend) {
    if (!c[backend]) throw new Error("Disabled in Settings → Plugins → cli-remote.");
    args.push(backend);
    if (c.host) args.push("--host", c.host);
    if (backend !== "codex" || c.codexDaemon) args.push("--daemon");
    else childEnv.CLI_REMOTE_DAEMON = "off";
    // Old Linux launchers parse argv before selecting the signed worker
    // release. Only Codex understood --mode before v0.1.11.
    if (backend === "codex") {
      if (c.codexMode !== "upstream") args.push("--mode", c.codexMode);
      if (c.codexReviewSeconds) childEnv.CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS = String(Number(c.codexReviewSeconds) * 1000);
    }
  }
  return { command: executable(c.command, env.PATH ?? ""), args, env: childEnv };
}

// Only saved, host-scoped settings determine the executable. RPCs accept no argv or environment.
export function run(
  plan: ProviderLaunch,
  extra: string[],
  timeout: number,
  signal?: AbortSignal,
  cwd = homedir(),
  progress?: (stage: string) => void,
  stdin?: string,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      plan.command,
      [...plan.args, ...extra],
      {
        env: plan.env,
        cwd,
        timeout,
        signal,
        maxBuffer: progress || extra[0] === "models" ? 512 * 1024 : 64 * 1024,
      },
      (error, stdout, stderr) => {
        // Keep unrelated SDK warnings and SSH debug output out of the settings screen.
        const diagnostic = stderr
          .split("\n")
          .filter((line) => line.startsWith("cli-remote: "))
          .at(-1);
        const output = extra.includes("--json") ? stdout.trim() : [error && diagnostic, stdout.trim()].filter(Boolean).join("\n");
        resolve({
          ok: !error,
          output: error?.killed
            ? "cli-remote timed out"
            : output || (error ? "cli-remote failed. Check the worker logs." : "OK"),
        });
      },
    );
    if (stdin !== undefined) child.stdin?.on("error", () => {}).end(stdin + "\n");
    if (progress) {
      let pending = "";
      child.stderr?.on("data", chunk => {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const stage = /^cli-remote: stage (release|runtime|verify|activate)$/.exec(line);
          if (stage) progress(stage[1]);
          // Forward only numeric transfer metrics, never arbitrary SSH stderr.
          const transfer = /^cli-remote: ((?:\d{1,3}% )?\d+\.\d MiB(?:\/\d+\.\d MiB)? \d+\.\d MiB\/s(?: ETA \d+s)?)$/.exec(line);
          if (transfer) progress(transfer[1]);
        }
      });
    }
  });
}

// Usage discovery can ask all providers for their binding simultaneously.
// Share only pending reads in the daemon environment. Never reuse a result
// across provider launch environments or after a command completes.
const pendingStatus = new Map<string, ReturnType<typeof run>>();
function readStatus(plan: ProviderLaunch, host: string | undefined, scoped: boolean) {
  const args = host ? ["status", "--json", "--host", host] : ["status", "--json"];
  const start = () => run(plan, args, host ? 25_000 : 10_000);
  if (scoped) return start();
  const key = JSON.stringify([plan.command, plan.env.CLI_REMOTE_SSH, host]);
  const pending = pendingStatus.get(key);
  if (pending) return pending;
  const request = start().finally(() => pendingStatus.delete(key));
  pendingStatus.set(key, request);
  return request;
}

export async function status(c: Connection, remote: boolean, env?: ProviderLaunch["env"]) {
  const plan = launch(c, undefined, env);
  const result = await readStatus(plan, undefined, !!env);
  if (!result.ok) throw new Error("Cannot read worker status. Update the cli-remote executable.");
  const worker = workerSchema.parse(JSON.parse(result.output));
  const host = c.host || plan.env.CLI_REMOTE_HOST || worker.host;
  const local = { ...worker, binding: worker.host, host };
  return remote ? centerStatus(c, local, env) : local;
}

export async function centerStatus(c: Connection, local: { host?: string; binding?: string }, env?: ProviderLaunch["env"]) {
  const { host, binding } = local;
  if (!host) throw new Error("Run cli-remote init worker --host <host> or set the center host.");
  const check = await readStatus(launch(c, undefined, env), host, !!env);
  if (!check.ok) throw new Error("Center unavailable. Check SSH and cli-remote on the center.");
  return { ...workerSchema.parse(JSON.parse(check.output)), binding, host };
}

export function doctor(c: Connection, backend: Backend, signal?: AbortSignal, cwd?: string) {
  return run(launch(c, backend), ["doctor"], 120_000, signal, cwd);
}

export async function sync(c: Connection, signal?: AbortSignal, progress?: (stage: string) => void) {
  const { role, host } = await status(c, false);
  if (role !== "worker" || !host) throw new Error("Run cli-remote init worker --host <host> first.");
  const plan = launch(c);
  if (progress) plan.env.CLI_REMOTE_PROGRESS = "1";
  return run(plan, ["update", "--host", host], 900_000, signal, homedir(), progress);
}
