import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { Backend } from "../backends";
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
