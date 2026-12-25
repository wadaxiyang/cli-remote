import type { SessionKey, SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { constants, lstatSync, realpathSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { home, workspaceProject } from "../platform";
import { atomicWrite } from "../distribution/files";
import { startLine } from "../transcript";

export const projectsDir = () => join(Bun.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "projects");

// The parent pins the workspace directory for ACP. The SDK mirror runs
// in a separate process and can still be flushing after the parent exits.
export function mirrorRoot() {
  const config = process.env.CLAUDE_CONFIG_DIR;
  if (!config || !process.env.CLI_REMOTE_CENTER_ID) return;
  if (!process.env.CLI_REMOTE_CC_RUNTIME) return config;
  if (realpathSync(config) !== config) throw new Error("invalid Claude mirror directory");
  return dirname(dirname(config));
}

function currentMirror(cwd: string) {
  try {
    const base = mirrorRoot();
    return !base || workspaceProject("cc", base, true) === realpathSync(cwd);
  } catch { return false; }
}

/** Claude Code's folder name for a project: the real path with every non-alphanumeric turned to `-`. */
export function projectKey(cwd: string): string {
  let path = cwd;
  try { path = realpathSync(cwd); } catch {}
  if (process.platform === "darwin") path = path.normalize("NFC");
  const name = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

const lines = (entries: SessionStoreEntry[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

async function appendTranscript(file: string, entries: SessionStoreEntry[]) {
  const handle = await open(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT |
    constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error("invalid Claude mirror file");
    await handle.appendFile(startLine(handle.fd, info.size, lines(entries)));
  } finally { await handle.close(); }
}

/** Mirrors session transcripts written by the remote claude into the local projects folder. */
export const mirror: SessionStore = {
  async append(key: SessionKey, entries: SessionStoreEntry[]) {
    if (!currentMirror(process.cwd())) throw new Error("Claude workspace changed");
    const parts = key.subpath === undefined ? [] : [key.sessionId, ...key.subpath.split("/")];
    if (![key.projectKey, key.sessionId, ...parts].every(p => p && p !== "." && p !== ".." && !/[\\/]/.test(p)) ||
        (process.env.CLI_REMOTE_CC_RUNTIME && (key.projectKey !== projectKey(process.cwd()) || !/^[a-f0-9-]{36}$/i.test(key.sessionId)))) {
      throw new Error("invalid Claude mirror target");
    }
    const name = parts.pop() ?? key.sessionId;
    let dir = projectsDir();
    const config = lstatSync(dirname(dir), { throwIfNoEntry: false });
    if (config && !config.isDirectory()) throw new Error("invalid Claude mirror directory");
    for (const part of ["", key.projectKey, ...parts]) {
      dir = join(dir, part);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) throw new Error("invalid Claude mirror directory");
    }
    if (!currentMirror(process.cwd())) throw new Error("Claude workspace changed");
    const base = join(dir, name);
    if (!key.subpath) return appendTranscript(base + ".jsonl", entries);
    const rest = entries.filter((e) => e.type !== "agent_metadata");
    const lastMeta = entries.findLast((e) => e.type === "agent_metadata");
    if (rest.length) await appendTranscript(base + ".jsonl", rest);
    if (lastMeta) { const { type: _, ...meta } = lastMeta; atomicWrite(`${base}.meta.json`, JSON.stringify(meta)); }
  },
  load: async () => null,
};

/** The local transcript of a session, preferring the one under this directory's project. */
export function localTranscript(sessionId: string, cwd: string, exact = false): string | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || !currentMirror(cwd)) return;
  const own = join(projectsDir(), projectKey(cwd), `${sessionId}.jsonl`);
  if (!lstatSync(dirname(projectsDir()), { throwIfNoEntry: false })?.isDirectory()) return;
  if (!lstatSync(projectsDir(), { throwIfNoEntry: false })?.isDirectory()) return;
  const valid = (path: string) => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file?.isFile() && file.nlink === 1 && (!exact || file.size > 0) &&
      lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory();
  };
  if (exact || process.env.CLI_REMOTE_CC_RUNTIME) {
    return valid(own) && realpathSync(own) === own ? own : undefined;
  }
  if (valid(own)) return own;
  try {
    for (const file of new Bun.Glob(`*/${sessionId}.jsonl`).scanSync({ cwd: projectsDir(), absolute: true, followSymlinks: false }))
      if (valid(file)) return file;
  } catch {}
  return undefined;
}
