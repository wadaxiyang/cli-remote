import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { home, nodeId, workspaceId } from "../platform";
import { sessionArgs } from "./writer";

const config = z.object({
  provider: z.literal("external"), adapter: z.literal("cac"),
  home: z.string().min(2), environment: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  claudeVersion: z.string().regex(/^\d+\.\d+\.\d+$/), cacVersion: z.literal("1.5.7"),
  generation: z.uuidv4().optional(),
}).strict();

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
const configPath = (dir: string) => join(dir, ".config/cli-remote/claude-runtime.json");
const marker = (dir: string) => join(dir, ".cli-remote/cc-external");
export const externalConfigured = (dir = home) => !!stat(configPath(dir)) || !!stat(marker(dir));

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

// Only a dedicated, fixed cac installation is supported. Never select an
// environment, source a login shell or derive a path from the worker's env.
function resolve(dir: string): ClaudeRuntime | undefined {
  if (!externalConfigured(dir)) return;
  try {
    const path = configPath(dir);
    required(file(path).size <= 4096);
    const cfg = config.parse(JSON.parse(readFileSync(path, "utf8")));
    const base = cfg.home;
    required(isAbsolute(base) && base !== dir && !/\s/.test(base) && realpathSync(base) === base);
    const root = join(base, ".cac"), envDir = join(root, "envs", cfg.environment);
    const settings = join(envDir, ".claude"), binary = join(root, "bin/claude");
    const read = (p: string) => { required(file(p).size <= 256); return readFileSync(p, "utf8").trim(); };
    required(!stat(join(root, "stopped")) && read(join(root, "current")) === cfg.environment);
    required(read(join(envDir, "version")) === cfg.claudeVersion);
    required(!stat(join(envDir, "proxy")) && !stat(join(envDir, "clone_source")) && !stat(join(settings, "settings.override.json")));
    const wrapper = file(binary);
    required(wrapper.size <= 1024 * 1024 && wrapper.mode & 0o111);
    required(readFileSync(binary, "utf8").split("\n", 3)[2] === "# CAC_WRAPPER_VER=" + cfg.cacVersion);
    const executable = file(join(root, "versions", cfg.claudeVersion, "claude"));
    required(executable.mode & 0o111);
    const hooks = ["cac-dns-guard.js", "fingerprint-hook.js"].map(name => file(join(root, name)));
    file(join(settings, "settings.json"));
    const rootStat = stat(settings)!;
    const uuid = read(join(envDir, "uuid"));
    required(uuid);
    const id = digest(["cac", base, cfg.environment, uuid, rootStat.dev, rootStat.ino,
      rootStat.birthtimeMs, cfg.generation]);
    return {
      id, binary, version: cfg.claudeVersion,
      revision: digest([id, cfg.claudeVersion, ...[wrapper, executable, ...hooks].map(s => [s.dev, s.ino, s.ctimeMs, s.size])]),
      env: {
        HOME: base, CLAUDE_CONFIG_DIR: settings, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash",
        LANG: "C.UTF-8", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
      },
    };
  } catch {
    throw new Error("Claude runtime unavailable. Check the center's dedicated cac installation, selection and version");
  }
}

// Only the daemon pins its selection. Identity and maintenance invocations
// run in separate processes and compare the current selection with the daemon.
let pinned: { revision?: string } | undefined;
export function externalRuntime(dir = home) {
  const runtime = resolve(dir);
  if (pinned && pinned.revision !== runtime?.revision) throw new Error("Claude runtime changed. Restart cli-remoted");
  return runtime;
}

export async function verifyRuntime(runtime: ClaudeRuntime) {
  // Never return raw auth output or spawn errors (including buffered stderr).
  const check = (args: string[], valid: (text: string) => boolean) => new Promise<boolean>(done => {
    execFile(runtime.binary, args, { env: runtime.env, cwd: runtime.env.HOME, timeout: 3500, maxBuffer: 16384 },
      (error, stdout) => {
        if (error && !(args[0] === "auth" && error.code === 1)) return done(false);
        try { done(valid(stdout)); } catch { done(false); }
      });
  });
  const [version, directory] = await Promise.all([
    check(["--version"], text => text.trim().split(/\s+/)[0] === runtime.version),
    check(["auth", "status"], text => JSON.parse(text).configDirectory === runtime.env.CLAUDE_CONFIG_DIR),
  ]);
  if (!version || !directory) throw new Error("Claude runtime version or configuration directory mismatch");
}

export async function initializeRuntime() {
  try {
    if (externalConfigured()) pinExternal();
    const runtime = resolve(home);
    if (runtime) await verifyRuntime(runtime);
    pinned = { revision: runtime?.revision };
    return runtimeIdentity();
  } catch {
    // A bad Claude installation must not prevent the other backends starting.
    pinned = { revision: "unavailable" };
    return "unavailable";
  }
}

// A deleted config must not silently enable the system CLI again.
export function pinExternal(dir = home) {
  mkdirSync(join(dir, ".cli-remote"), { recursive: true, mode: 0o700 });
  if (!stat(marker(dir))) writeFileSync(marker(dir), "cac\n", { mode: 0o600, flag: "wx" });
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
export function prepareExternal(runtime: ClaudeRuntime, binding: ClaudeBinding, args: string[], dir = home, center = nodeId()) {
  if (binding.runtime !== runtime.id) throw new Error("Claude runtime changed");
  const scope = scopeId(binding, center);
  const { resume, create, ephemeral } = sessionArgs(args);
  const helper = args.length === 1 && args[0] === "--version" || args[0] === "auth" && args[1] === "status";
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
    mkdirSync(owners, { recursive: true, mode: 0o700 });
    try { writeFileSync(join(owners, create), scope, { flag: "wx", mode: 0o600 }); }
    catch { throw new Error("Claude session already reserved or unavailable"); }
  }
  return { ...runtime.env, CLAUDE_CODE_PROJECT_DIR_NAME: scope };
}

export function runtimeIdentity() {
  try { return externalRuntime()?.id; } catch { return "unavailable"; }
}
