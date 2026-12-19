import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { z } from "zod";
import { atomicWrite } from "./distribution/files";
import { home, workspaceId } from "./platform";
import type { Backend } from "./backends";
import type { ClaudeBinding } from "./claude/runtime";

const label = z.string().trim().min(1).max(200).regex(/^[^\x00-\x1f]+$/);
const view = z.object({
  projectId: label, workspaceId: label, project: label.optional(), workspace: label.optional(),
}).strict();
const registration = z.object({
  id: z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
  cwd: z.string().max(4096).refine(s => isAbsolute(s) && normalize(s) === s && !s.includes("\0")),
  view: view.optional(),
}).strict();
export type Registration = z.infer<typeof registration>;

// The launcher selects the workspace. A matching directory alone is ambiguous.
// Do not read agent state, prompt text or project files.
export function paseoView(cwd: string, id: string | undefined, dir = home) {
  if (!id) return;
  try {
    const load = (name: string) => {
      const file = join(dir, ".paseo/projects", name + ".json");
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || realpathSync(file) !== file) return [];
      const rows: unknown = JSON.parse(readFileSync(file, "utf8"));
      return Array.isArray(rows) ? rows : [];
    };
    const spaces = load("workspaces").filter(s => s?.workspaceId === id);
    const space = spaces[0];
    if (spaces.length !== 1 || space.cwd !== cwd) return;
    const projects = load("projects").filter(p => p?.projectId === space.projectId);
    if (projects.length !== 1) return;
    const project = projects[0];
    return view.safeParse({
      projectId: project.projectId, workspaceId: id,
      project: label.safeParse(project.customName || project.displayName).data,
      workspace: label.safeParse(space.title || space.displayName || space.branch).data,
    }).data;
  } catch { return; }
}

export type HistoryTarget = { backend: Backend; cwd: string; claude?: ClaudeBinding; writer?: string };

export function historyEnabled(dir: string) {
  try {
    const path = join(dir, "history-web/auto");
    const stat = lstatSync(path);
    return stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid!() && realpathSync(path) === path;
  } catch { return false; }
}

// Keep Web indexing independent of the vendor stream and the daemon replay log.
// The center supplies all identity fields and the backend from the original spawn.
export function registerHistory(dir: string, center: string, worker: string, target: HistoryTarget, input: unknown) {
  try {
    const parsed = registration.safeParse(input);
    if (!parsed.success || !historyEnabled(dir)) return;
    const { id, cwd, view } = parsed.data;
    const { backend, claude, writer } = target;
    const scope = workspaceId("", worker, cwd, center);
    if (backend === "cc") {
      if (!claude || writer !== id || claude.worker !== worker || claude.project !== cwd) return;
    } else if (backend !== "codex" && target.cwd !== join(dir, backend, scope)) return;
    const row = { center, worker, backend, scope, runtime: claude?.runtime ?? "-", id, cwd, view, updated: Date.now() };
    atomicWrite(join(dir, "history-web/auto", randomUUID() + ".json"), JSON.stringify(row));
    return true;
  } catch { /* An unavailable index must never interrupt an ACP session. */ }
}
