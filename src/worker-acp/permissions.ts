import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { EDITS, READS } from "../claude/names";

export const workerModes = ["manual", "accept-edits", "auto", "full-access"] as const;
export type WorkerMode = typeof workerModes[number];

export function workerMode(value: unknown): WorkerMode {
  if (!workerModes.includes(value as WorkerMode)) throw new Error("choose one mode: " + workerModes.join(", "));
  return value as WorkerMode;
}

export type Reviewer = "grok" | "dsh" | "worker";
const autoOptions = {
  grok: { name: "Auto review (Grok)", description: "Use Grok Auto. Reviews may use additional tokens. Unverified calls require approval." },
  dsh: { name: "Auto review (DSH experimental)", description: "DSH reviews calls with the current model. Uses additional tokens." },
  worker: { name: "Auto (worker rules)", description: "Allow project files and a limited set of simple commands. Ask for other tools." },
};

export function modeOption(currentValue: WorkerMode, reviewer: Reviewer): SessionConfigOption {
  return {
    id: "mode", category: "mode", type: "select", name: "Permissions", currentValue,
    options: [
      { value: "manual", name: "Manual", description: "Ask before every worker tool call" },
      { value: "accept-edits", name: "Accept edits", description: "Allow project reads and edits. Ask for shell and external MCP." },
      { value: "auto", ...autoOptions[reviewer] },
      { value: "full-access", name: "Full access", description: "Run worker tools and external MCP without prompting, as the worker user" },
    ],
  };
}

// A permission heuristic, not an OS sandbox. Do not infer a file scope from
// arbitrary shell strings, external tool names or paths that follow links.
function projectFile(cwd: string, path: unknown, edit: boolean) {
  if (typeof path !== "string" || !path || path.startsWith("~") || path.split(sep).includes("..") || path.includes("\0")) return false;
  const rel = relative(cwd, resolve(cwd, path));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
  let current = cwd;
  for (const segment of rel.split(sep)) {
    if ([".git", ".ssh", ".gnupg", ".aws", ".claude", ".codex", ".cli-remote"].includes(segment) ||
        /^\.env($|\.)/.test(segment)) return false;
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) return false;
    } catch (error) {
      if (!edit || (error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
  }
  return true;
}

export function automatic(mode: WorkerMode, cwd: string, title: string, raw: unknown, reviewer: Reviewer) {
  if (mode === "full-access") return true;
  if (mode === "manual" || (mode === "auto" && reviewer !== "worker") || !title.startsWith("worker__") ||
      !raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const tool = title.slice("worker__".length), input = raw as Record<string, unknown>;
  if (tool === "Bash") return mode === "auto" && !input.run_in_background &&
    typeof input.command === "string" && ["pwd", "whoami", "uname", "uname -a", "date"].includes(input.command.trim());
  if (tool === "Glob" || tool === "Grep") {
    if (tool === "Glob" && (typeof input.pattern !== "string" || /(^\/|\.\.|\\|[{}])/.test(input.pattern))) return false;
    return projectFile(cwd, input.path ?? ".", false);
  }
  const edit = EDITS.includes(tool);
  return (edit || READS.includes(tool)) && projectFile(cwd, tool === "NotebookEdit" ? input.notebook_path : input.file_path, edit);
}
