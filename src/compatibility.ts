import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { agentTarget } from "./managed/paths";
import { promisify } from "node:util";
import baseline from "../compatibility.json";
import pkg from "../package.json";
import { home } from "./platform";
import type { Backend } from "./backends";

export const { cli, bundled, paseo } = baseline;
export const workerCodex = pkg.dependencies["@openai/codex"];
export type Version = { version?: string; publicVersion?: string; missing?: boolean };
type Status = "verified" | "compatible" | "untested" | "incompatible";
export type Assessment = { backend: Backend; installed?: string; tested: string; status: Status; reason: string };

export function parseVersion(text: unknown) {
  if (typeof text !== "string") return;
  return text.match(/(?:^|[\s/v])(\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[\w.-]{1,40})?)(?=$|\s|[,)])/i)?.[1];
}

export function vendorVersion(backend: Backend, stdout: string): Version {
  const version = parseVersion(stdout);
  const publicVersion = backend === "grok" && stdout.match(/\bpublic (\d+\.\d+\.\d+)\b/)?.[1];
  return publicVersion ? { version, publicVersion } : { version };
}

export function assess(backend: Backend, info: Version, capabilities?: boolean): Assessment {
  const installed = info.version;
  const tested = cli[backend].tested;
  const result = (status: Status, reason: string) => ({ backend, installed, tested, status, reason });
  if (info.missing) return result("incompatible", "CLI not found");
  if (installed && backend === "codex" && installed !== workerCodex) {
    return result("incompatible", "worker exec-server requires " + workerCodex);
  }
  if (capabilities === false) return result("incompatible", "required protocol capability missing");
  if (!installed) return result("untested", "version unavailable");
  if (installed === tested) return result("verified", "matches tested baseline");
  if (backend === "cc") return result("untested", "outside this release’s tested Claude Code version");
  return capabilities ? result("compatible", "required probes passed") : result("untested", "run worker doctor to check capabilities");
}

export function checkVersion(backend: Backend, version?: string) {
  const check = assess(backend, { version });
  if (check.status === "incompatible") throw new Error(backend + " " + version + ": " + check.reason);
  if (check.status === "untested") console.error(`cli-remote: ${backend} ${version ?? "unknown"} untested (tested ${check.tested})`);
}

// Daemon-local only. Stat the executable target again after CLI self-updates.
// Never cache a failed probe or pass version command output to the worker.
export function versionService(env = process.env, directory = home) {
  const cache = new Map<Backend, { fingerprint: string; result: Promise<Version> }>();
  return async (backend: Backend): Promise<Version> => {
    const { env: environment, binary: bin, runtime } = agentTarget(backend, env, directory);
    if (!bin) return { missing: true };
    const st = statSync(bin, { throwIfNoEntry: false });
    if (!st) return {};
    const fingerprint = [bin, st.dev, st.ino, st.size, st.ctimeMs, st.mtimeMs].join("/");
    const prev = cache.get(backend);
    if (!runtime && prev?.fingerprint === fingerprint) return prev.result;
    const result = promisify(execFile)(bin, ["--version"], {
      env: environment, cwd: directory, timeout: 8000, maxBuffer: 16384,
    }).then(({ stdout }) => vendorVersion(backend, stdout), () => ({ version: undefined }));
    cache.set(backend, { fingerprint, result });
    const version = await result;
    if (runtime && version.version !== runtime.version) throw new Error("Claude runtime version mismatch");
    if (!version.version && cache.get(backend)?.result === result) cache.delete(backend);
    return version;
  };
}
