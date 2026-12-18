import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { Backend } from "../backends";
import { externalRuntime } from "../claude/runtime";
import { home } from "../platform";

export const versionPattern = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
export const command = (backend: Backend) => backend === "cc" ? "claude" : backend;
export const store = (backend: Backend, directory = home) => join(directory, ".cli-remote/agents", backend);

export function current(backend: Backend, directory = home) {
  const path = join(store(backend, directory), "current");
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const version = readlinkSync(path);
  if (!versionPattern.test(version)) throw new Error("invalid managed " + backend + " selection");
  return version;
}

export function previous(backend: Backend) {
  const file = join(store(backend), "previous");
  if (!existsSync(file)) return;
  const version = readFileSync(file, "utf8");
  if (version !== "system" && !versionPattern.test(version)) throw new Error("invalid rollback version");
  return version;
}

// Resolve the link once per launch. Running agents keep their original PATH.
export function agentEnv(backend: Backend, env: NodeJS.ProcessEnv, directory = home) {
  const version = current(backend, directory);
  const paths = [join(directory, ".local/bin"), env.PATH ?? ""];
  if (version) {
    const dir = join(store(backend, directory), version);
    const bin = lstatSync(join(dir, "bin", command(backend)), { throwIfNoEntry: false });
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || !bin?.isFile() || !(bin.mode & 0o100)) {
      throw new Error("managed " + backend + " damaged. Inspect the installation or run cli-remote cli rollback " + backend);
    }
    paths.unshift(join(dir, "bin"));
    if (backend === "codex") paths.unshift(join(dir, "codex-path"));
  }
  return { ...env, PATH: paths.join(":"), ...(version && backend === "cc" && { DISABLE_AUTOUPDATER: "1" }) };
}

// All center-side consumers (sessions, account probes, catalog and usage)
// must resolve the same executable and configuration directory.
export function agentTarget(backend: Backend, base: NodeJS.ProcessEnv, directory = home) {
  const runtime = backend === "cc" ? externalRuntime(directory) : undefined;
  if (runtime) return { binary: runtime.binary, env: runtime.env, runtime };
  const env: NodeJS.ProcessEnv = agentEnv(backend, base, directory);
  return { binary: Bun.which(command(backend), { PATH: env.PATH }), env, runtime };
}
