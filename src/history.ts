import { existsSync, closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { backends, type Backend } from "./backends";
import { knownCenter } from "./machine";
import { home, nodeId, workspaceId, workspaceState } from "./platform";

export type Summary = { backend: Backend; sessionId: string; cwd: string; title: string; updatedAt: string };

export function shortTitle(value: unknown) {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().slice(0, 100) : "";
}

// Read a bounded prefix for old native transcripts. Don't return assistant
// text, tool results or the rest of a transcript to the session picker.
function firstTitle(path: string, backend: Backend) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(32768);
    const n = readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString("utf8", 0, n).split("\n")) {
      try {
        const entry = JSON.parse(line);
        if (backend === "codex" && entry.type === "userMessage") return shortTitle(entry.text);
        if (backend !== "cc" || entry.type !== "user" || entry.isMeta || entry.toolUseResult) continue;
        const content = entry.message?.content;
        const title = shortTitle(Array.isArray(content) ? content.find(c => c?.type === "text")?.text : content);
        if (title && !title.startsWith("<")) return title;
      } catch { /* partial or legacy entry */ }
    }
  } finally { closeSync(fd); }
}

export function summaries(backend: Backend, dir: string, cwd: string): Summary[] {
  const rows = new Map<string, Summary>();
  const glob = new Bun.Glob(backend === "cc" ? "projects/*/*.jsonl" : "*.jsonl");
  for (const file of glob.scanSync({ cwd: dir, absolute: true, followSymlinks: false })) {
    const sessionId = basename(file, ".jsonl");
    if (!(backend === "cc" ? /^[a-f0-9-]{36}$/i : /^[\w-]+$/).test(sessionId)) continue;
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || !stat.size || !realpathSync(file).startsWith(realpathSync(dir) + "/")) continue;
      let title: string | undefined;
      if (backend === "cc" || backend === "codex") title = firstTitle(file, backend);
      else {
        try { title = shortTitle(JSON.parse(readFileSync(join(dir, "meta", sessionId + ".json"), "utf8")).title); }
        catch { /* pre-index session */ }
      }
      const updatedAt = stat.mtime.toISOString();
      title ||= basename(cwd) + " · " + updatedAt.slice(0, 16).replace("T", " ") + " · " + sessionId.slice(0, 8);
      if ((rows.get(sessionId)?.updatedAt ?? "") < updatedAt) rows.set(sessionId, { backend, sessionId, cwd, title, updatedAt });
    } catch { /* removed during the scan */ }
  }
  return [...rows.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function listHistory(args: string[], host: (flag: string | undefined, cc: boolean) => Promise<string>) {
  let flag: string | undefined, only: Backend | undefined, all = false, json = false;
  while (args.length) {
    const arg = args.shift();
    if (arg === "--host" && args[0]) flag = args.shift();
    else if (arg === "--backend" && backends.includes(args[0] as Backend)) only = args.shift() as Backend;
    else if (arg === "--all") all = true;
    else if (arg === "--json") json = true;
    else throw new Error("usage: cli-remote sessions [--backend cc|codex|grok|dsh] [--host <host>] [--all] [--json]");
  }
  const target = await host(flag, only === "cc");
  const id = knownCenter(target);
  if (id) process.env.CLI_REMOTE_CENTER_ID = id;
  const machine = nodeId(), cwd = realpathSync(process.cwd());
  const rows: Summary[] = [];
  let activeRuntime: Promise<string | null | undefined> | undefined;
  const collect = async (backend: Backend, dir: string, project: string) => {
    if (backend === "cc" && (existsSync(join(dir, "runtimes")) || (id && existsSync(join(dirname(dir), ".external", id))))) {
      // Offline listings cannot establish which external identity is selected.
      activeRuntime ??= import("./workers").then(m => m.checkCenter(target, [], true))
        .then(info => info.centerId === id && info.ccRuntime !== "unavailable" ? info.ccRuntime : null)
        .catch(() => null);
      const runtime = await activeRuntime;
      if (runtime === null) return;
      if (runtime) dir = join(dir, "runtimes", runtime);
      if (!existsSync(dir) || (runtime && realpathSync(dir) !== dir)) return;
    }
    rows.push(...summaries(backend, dir, project));
  };
  for (const backend of only ? [only] : backends) {
    const root = join(process.env.XDG_STATE_HOME || join(home, ".local/state"), "cli-remote", backend);
    if (!all) {
      await collect(backend, workspaceState(backend, target, cwd), cwd);
      continue;
    }
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const dir = join(root, entry.name);
      try {
        const project = readFileSync(join(dir, ".project"), "utf8");
        if (entry.name !== workspaceId(target, machine, project) || realpathSync(project) !== project || !statSync(project).isDirectory()) continue;
        await collect(backend, dir, project);
      } catch { /* missing project or old scope without a verified path */ }
    }
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (json) console.log(JSON.stringify({ sessions: rows }));
  else for (const r of rows) console.log(r.updatedAt, r.backend, r.sessionId, JSON.stringify(r.cwd), r.title);
}
