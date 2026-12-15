import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ancestors, home } from "./platform";
import type { Backend } from "./backends";

const budget = 32 * 1024;
type Source = { path: string; bytes: number; status: "selected" | "duplicate" | "truncated" | "skipped" };
type Document = { path: string; text: string };

function normalize(text: string) {
  return text.replaceAll("\r\n", "\n").trim();
}

// Don't read an entire large file to extract a prefix. Drop any unfinished
// UTF-8 sequence at the budget boundary.
function prefix(fd: number, length: number, truncated: boolean) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buffer, offset, length - offset, null);
    if (!n) break;
    offset += n;
  }
  return normalize(new TextDecoder().decode(buffer.subarray(0, offset), { stream: truncated }));
}

// Never expand arbitrary Markdown imports. Remove standalone @ references
// and verbatim copies of the common rules, preserving Claude-only additions.
function supplement(text: string, path: string, shared: Document[]) {
  if (!shared.length) return text;
  const paths = new Set(shared.map(d => d.path));
  const copied = new Set(shared.flatMap(d => d.text.split(/\n{2,}/)));
  const clean = (part: string) => {
    const lines = part.split("\n").filter(line => {
      const ref = line.trim();
      return !ref.startsWith("@") || !paths.has(resolve(dirname(path), ref.slice(1)));
    });
    let result = "\n" + lines.join("\n") + "\n";
    for (const doc of shared) result = result.replaceAll("\n" + doc.text + "\n", "\n");
    // Keep headings introducing Claude-specific rules, even if shared.
    return result.slice(1, -1).split(/(\n{2,})/).map(block =>
      !block.startsWith("#") && copied.has(block) ? "" : block).join("");
  };
  // Preserve examples containing literal @ references or sample instructions.
  if (shared.some(d => d.text === text)) return "";
  return text.split(/(^ {0,3}```[^\n]*\n[\s\S]*?^ {0,3}```[ \t]*$|^ {0,3}~~~[^\n]*\n[\s\S]*?^ {0,3}~~~[ \t]*$)/m)
    .map((block, i) => i % 2 ? block : clean(block)).join("").trim();
}

function render(docs: Document[]) {
  return docs.map(d => `Contents of ${d.path}:\n\n${d.text}`).join("\n\n");
}

/** Discover worker files only along the active project path. A worktree's
 * .git is a file. Outside Git only the working directory participates. */
export function projectInstructions(cwd: string, claude = false, user = home) {
  const dirs = ancestors(realpathSync(cwd));
  const root = dirs.findLast(d => existsSync(join(d, ".git"))) ?? dirs.at(-1)!;
  const sources: Source[] = [];
  const shared: Document[] = [], extra: Document[] = [];
  const seen = new Set<string>();
  const files = new Set<string>();
  let remaining = budget;

  function collect(path: string, common: boolean) {
    let fd: number | undefined;
    try {
      const target = realpathSync(path);
      const rel = relative(root, target);
      // Never automatically forward an out-of-project AGENTS.md symlink.
      if (common && (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))) {
        sources.push({ path, bytes: 0, status: "skipped" });
        return false;
      }
      fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile()) return false;
      const source: Source = { path, bytes: stat.size, status: "selected" };
      if (files.has(target)) {
        sources.push({ ...source, status: "duplicate" });
        return true;
      }
      let text: string;
      if (common) {
        const truncated = stat.size > remaining;
        const length = Math.min(remaining, stat.size);
        text = prefix(fd, length, truncated);
        if (truncated) source.status = "truncated";
        if (!text && !truncated) return false;
        remaining -= length;
      } else {
        // Keep the existing Claude memory search and size behavior independent
        // of the shared AGENTS.md budget.
        text = normalize(readFileSync(fd, "utf8"));
        if (!text) return false;
        text = supplement(text, path, shared);
      }
      files.add(target);
      if (text && !seen.has(text)) {
        seen.add(text);
        (common ? shared : extra).push({ path, text });
      } else if (source.status === "selected") source.status = "duplicate";
      sources.push(source);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") sources.push({ path, bytes: 0, status: "skipped" });
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  for (const dir of dirs.slice(dirs.indexOf(root))) {
    if (!collect(join(dir, "AGENTS.override.md"), true)) collect(join(dir, "AGENTS.md"), true);
  }
  if (claude) {
    const paths = new Set([join(user, ".claude", "CLAUDE.md"),
      ...dirs.flatMap(d => [join(d, "CLAUDE.md"), join(d, ".claude", "CLAUDE.md"), join(d, "CLAUDE.local.md")])]);
    for (const path of paths) collect(path, false);
  }
  const common = shared.length
    ? "# Worker project instructions\nFollow these project rules within their directories. More specific directories take precedence.\n\n" + render(shared)
    : "";
  return { common, claude: render(extra), sources };
}

export function instructionCheck(cwd: string, backend: Backend) {
  const { sources } = projectInstructions(cwd, backend === "cc");
  const files = sources.map(({ path, bytes, status }) =>
    `${JSON.stringify(relative(cwd, path))} (${bytes} B${status === "selected" ? "" : ", " + status})`);
  const method = backend === "codex" ? "Codex native discovery (default paths only)"
    : backend === "cc" ? "worker system prompt" : "worker first prompt";
  return {
    name: backend + " instructions",
    result: sources.some(s => s.status === "skipped" || s.status === "truncated") ? "warn" as const : "ok" as const,
    detail: `${method}, discovery only, model receipt not tested: ${files.join(", ") || "no files"}`,
  };
}

export function printInstructionCheck(cwd: string, backend: Backend) {
  const check = instructionCheck(cwd, backend);
  console.log("[" + check.result + "]", check.name, check.detail);
}
