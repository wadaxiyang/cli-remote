import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { home, nodeId, workspaceId } from "../platform";
import { current, store } from "../managed/selection";
import { sessionArgs } from "./writer";
import { auditSettings, policies, privacyEnv } from "./audit";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const defaultLauncher = "/usr/local/libexec/cli-remote-claude";
export const checkProtocol = "cli-remote-linux-v2";
const config = z.object({
  provider: z.literal("linux"),
  home: z.string().min(2),
  launcher: z.string().default(defaultLauncher),
  systemVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  privacy: z.enum(policies).default("strict"),
  identity: z.object({ id: hash, directory: hash }).strict().optional(),
  generation: z.uuidv4().optional(),
}).strict();

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
export const configPath = (dir: string) => join(dir, ".config/cli-remote/claude-runtime.json");
export const marker = (dir: string) => join(dir, ".cli-remote/cc-external");
export const isolationConfigured = (dir = home) => !!stat(configPath(dir)) || !!stat(marker(dir));

export type ClaudeRuntime = {
  id: string;
  revision: string;
  binary: string;
  version: string;
  env: NodeJS.ProcessEnv;
};

function required(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid runtime");
}

function file(path: string) {
  const s = stat(path);
  required(s && s.isFile() && realpathSync(path) === path);
  return s;
}

// A trusted center selects one dedicated account directory. Worker input
// never determines the executable, helper, state directory or installation.
export function linuxConfig(dir = home) {
  if (!isolationConfigured(dir)) return;
  return readConfig(configPath(dir));
}

export type LinuxConfig = z.infer<typeof config>;
export function readConfig(path: string) {
  try {
    const st = file(path);
    required(st.size <= 4096 && st.uid === process.getuid!() && !(st.mode & 0o022));
    return config.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("Claude runtime unavailable. Expected a Linux configuration. Legacy cac installations require separate setup");
  }
}

export function directoryId(cfg: LinuxConfig) {
  const root = lstatSync(join(cfg.home, ".claude"));
  return digest(["linux", cfg.home, root.dev, root.ino, root.birthtimeMs, cfg.generation]);
}

export function resolveConfig(dir: string, cfg: LinuxConfig, audit = true): ClaudeRuntime {
  try {
    const base = cfg.home, binary = cfg.launcher;
    const settings = join(base, ".claude");
    for (const path of [base, settings, ...["projects", "sessions", "backups"].map(name => join(settings, name))]) {
      const st = stat(path);
      required(isAbsolute(path) && path !== dir && st?.isDirectory() && realpathSync(path) === path &&
        st.uid === process.getuid!() && !(st.mode & 0o077));
    }
    const managed = current("cc", dir);
    const version = managed ?? cfg.systemVersion;
    required(version);
    const selected = managed ? join(store("cc", dir), managed, "bin/claude") : join(dir, ".local/bin/claude");
    const executable = managed ? selected : realpathSync(selected);
    const program = file(executable), helper = file(binary);
    required(isAbsolute(binary) && binary !== executable && (helper.mode & 0o111) &&
      !(helper.mode & 0o6022) && (program.mode & 0o111));
    const directory = directoryId(cfg);
    const id = cfg.identity?.id ?? directory;
    const path = join(base, ".runtime-id");
    if (cfg.identity) {
      const identity = file(path);
      required(identity.uid === process.getuid!() && !(identity.mode & 0o077) && identity.size === 65 &&
        readFileSync(path, "utf8") === id + "\n" && cfg.identity.directory === directory);
    } else required(!stat(path));
    if (audit) required(!auditSettings(settings, cfg.privacy).some(f => f.severity === "block"));
    return {
      id, binary, version,
      revision: digest([id, directory, cfg.privacy, executable, version, binary, ...[helper, program].map(s => [s.dev, s.ino, s.ctimeMs, s.size])]),
      env: {
        HOME: base, CLAUDE_CONFIG_DIR: settings, PATH: "/usr/bin:/bin", SHELL: "/bin/bash",
        CLI_REMOTE_CC_PROGRAM: executable, CLI_REMOTE_CC_ID: id,
        LANG: "C.UTF-8", ...privacyEnv(cfg.privacy),
      },
    };
  } catch {
    throw new Error("Claude runtime unavailable. Check Linux launcher, directory binding, settings audit and selected Claude installation");
  }
}

function resolve(dir: string, audit = true) {
  const cfg = linuxConfig(dir);
  if (cfg) return resolveConfig(dir, cfg, audit);
}

// Only the daemon pins its selection. Identity and maintenance invocations
// run in separate processes and compare the current selection with the daemon.
let pinned: { revision?: string; failure?: string } | undefined;
export const startupFailure = () => pinned?.failure;
export function isolatedRuntime(dir = home) {
  const runtime = resolve(dir);
  if (pinned && pinned.revision !== runtime?.revision) throw new Error("Claude runtime changed. Restart cli-remoted");
  return runtime;
}

class ProbeFailure extends Error {
  constructor(readonly reason: string) { super("Claude Linux runtime " + reason); }
}

// Return only a fixed diagnostic. Never forward auth output or a spawn error.
function probe(runtime: ClaudeRuntime, stage: "namespace" | "version" | "auth-directory",
               args: string[], valid: (text: string) => boolean) {
  const timeout = stage === "namespace" ? 3500 : 8000;
  return new Promise<void>((resolve, reject) => {
    execFile(runtime.binary, args, { env: runtime.env, cwd: runtime.env.HOME, timeout, maxBuffer: 16384 },
      (error, stdout) => {
        if (error && !(stage === "auth-directory" && error.code === 1)) {
          return reject(new ProbeFailure(stage + (error.killed ? "-timeout" : "-failed")));
        }
        try { if (valid(stdout)) return resolve(); } catch { /* malformed output */ }
        reject(new ProbeFailure(stage + "-mismatch"));
      });
  });
}

export function verifyNamespace(runtime: ClaudeRuntime) {
  return probe(runtime, "namespace", ["--cli-remote-check"], text => text.trim() === checkProtocol);
}

export async function verifyRuntime(runtime: ClaudeRuntime) {
  await verifyNamespace(runtime);
  await Promise.all([
    probe(runtime, "version", ["--version"], text => text.trim().split(/\s+/)[0] === runtime.version),
    probe(runtime, "auth-directory", ["auth", "status"], text => JSON.parse(text).configDirectory === "/home/claude/.claude"),
  ]);
}

export async function initializeRuntime(syncLauncher?: () => Promise<void>) {
  try {
    if (isolationConfigured()) pinIsolation();
    if (syncLauncher) {
      try { await syncLauncher(); }
      catch {
        console.error("cli-remoted: Claude launcher synchronization failed. Run cli-remote update in a terminal");
        pinned = { revision: "unavailable", failure: "launcher-update" };
        return "unavailable";
      }
    }
    const runtime = resolve(home);
    if (runtime) await verifyRuntime(runtime);
    pinned = { revision: runtime?.revision };
    return runtimeIdentity();
  } catch (error) {
    // A bad Claude installation must not prevent the other backends starting.
    pinned = { revision: "unavailable", failure: error instanceof ProbeFailure ? error.reason : "configuration" };
    return "unavailable";
  }
}

// A deleted config must not silently enable the system CLI again.
export function pinIsolation(dir = home) {
  mkdirSync(join(dir, ".cli-remote"), { recursive: true, mode: 0o700 });
  if (!stat(marker(dir))) writeFileSync(marker(dir), "linux\n", { mode: 0o600, flag: "wx" });
}

export type ClaudeBinding = { runtime: string; worker: string; project: string };
export function scopeId(binding: ClaudeBinding, center: string) {
  const { worker, project, runtime } = binding;
  if (!z.uuidv4().safeParse(worker).success || typeof project !== "string" || !isAbsolute(project) ||
      project.includes("\0") || !/^[0-9a-f]{64}$/.test(runtime)) throw new Error("invalid Claude binding");
  return digest(["cc", workspaceId("", worker, project, center), runtime]);
}

export function bindingFor(cwd: string): ClaudeBinding | undefined {
  const runtime = process.env.CLI_REMOTE_CC_RUNTIME;
  if (runtime) return { runtime, worker: nodeId(), project: realpathSync(cwd) };
}

export function scopeDir(binding: ClaudeBinding, center: string) {
  return ".cli-remote/ws/cc/" + scopeId(binding, center);
}

// Only a center-created owner record can authorize native resume. Claude
// itself may search sibling projects for an unknown ID.
export function prepareIsolated(runtime: ClaudeRuntime, binding: ClaudeBinding, args: string[], dir = home, center = nodeId()) {
  if (binding.runtime !== runtime.id) throw new Error("Claude runtime changed");
  return prepareScope(runtime, scopeId(binding, center), args, dir);
}

export function prepareScope(runtime: ClaudeRuntime, scope: string, args: string[], dir = home) {
  hash.parse(scope);
  const { resume, create, ephemeral } = sessionArgs(args);
  const helper = args.length === 1 && ["--version", "--cli-remote-check"].includes(args[0]!) || args[0] === "auth" && args[1] === "status";
  if (!helper && !ephemeral && !create && !resume) throw new Error("Claude session ID required");
  if (args.includes("--fork-session") || args.includes("--worktree")) throw new Error("unsupported external Claude operation");
  const config = runtime.env.CLAUDE_CONFIG_DIR!;
  const projects = join(config, "projects"), project = join(projects, scope);
  for (const path of [projects, project]) {
    const s = stat(path);
    if (s && !s.isDirectory()) throw new Error("invalid Claude project storage");
  }
  const owners = join(dir, ".cli-remote/cc-owners");
  if (stat(owners) && realpathSync(owners) !== owners) throw new Error("invalid Claude ownership directory");
  if (resume) {
    const owner = join(owners, resume), record = join(project, resume + ".jsonl");
    const history = stat(record);
    if (!stat(owner)?.isFile() || readFileSync(owner, "utf8") !== scope ||
        !history?.isFile() || !history.size) throw new Error("unknown Claude session or missing native history");
  }
  if (create && !ephemeral) {
    mkdirSync(project, { recursive: true, mode: 0o700 });
    mkdirSync(owners, { recursive: true, mode: 0o700 });
    try { writeFileSync(join(owners, create), scope, { flag: "wx", mode: 0o600 }); }
    catch { throw new Error("Claude session already reserved or unavailable"); }
  }
  return helper || (ephemeral && !resume) ? { ...runtime.env } :
    { ...runtime.env, CLAUDE_CODE_PROJECT_DIR_NAME: scope };
}

// An already-running writer retains its original read-only executable
// mount. A version switch must not terminate it or replay its inputs.
export function activeRuntimeIdentity() {
  try { return resolve(home, false)?.id; } catch { return "unavailable"; }
}

export function runtimeIdentity() {
  try { return isolatedRuntime()?.id; } catch { return "unavailable"; }
}
