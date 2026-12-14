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
  }
  return { command: executable(c.command, env.PATH ?? ""), args, env: childEnv };
}

// Only saved, host-scoped settings determine the executable. RPCs accept no argv or environment.
export function run(
  plan: ProviderLaunch,
  extra: string[],
  timeout: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      plan.command,
      [...plan.args, ...extra],
      {
        env: plan.env,
        cwd: homedir(),
        timeout,
        signal,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        // Keep unrelated SDK warnings and SSH debug output out of the settings screen.
        const diagnostic = stderr
          .split("\n")
          .filter((line) => line.startsWith("cli-remote: "))
          .at(-1);
        const output = [error && diagnostic, stdout.trim()].filter(Boolean).join("\n");
        resolve({
          ok: !error,
          output: error?.killed
            ? "cli-remote timed out"
            : output || (error ? "cli-remote failed. Check the worker logs." : "OK"),
        });
      },
    );
  });
}

export async function status(c: Connection, remote: boolean, env?: ProviderLaunch["env"]) {
  const plan = launch(c, undefined, env);
  const result = await run(plan, ["status", "--json"], 10_000);
  if (!result.ok) throw new Error("Cannot read worker status. Update the cli-remote executable.");
  const worker = workerSchema.parse(JSON.parse(result.output));
  const host = c.host || plan.env.CLI_REMOTE_HOST || worker.host;
  if (!remote) return { ...worker, host };
  if (!host) throw new Error("Run cli-remote init worker --host <host> or set the center host.");
  const check = await run(plan, ["status", "--json", "--host", host], 25_000);
  if (!check.ok) throw new Error(check.output);
  return { ...workerSchema.parse(JSON.parse(check.output)), host };
}

export function doctor(c: Connection, backend: Backend, signal?: AbortSignal) {
  return run(launch(c, backend), ["doctor"], 120_000, signal);
}

export async function sync(c: Connection, signal?: AbortSignal) {
  const { role, host } = await status(c, false);
  if (role !== "worker" || !host) throw new Error("Run cli-remote init worker --host <host> first.");
  return run(launch(c), ["update", "--host", host], 900_000, signal);
}
