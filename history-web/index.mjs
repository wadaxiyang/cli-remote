import { createHash } from "node:crypto";
import { unlinkSync, lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { join, basename, isAbsolute, normalize, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;
export const digest = (fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const label = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");

function file(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.isFile() && stat.nlink === 1n && stat.uid === BigInt(process.getuid()) && realpathSync(path) === path)
      return stat;
  } catch {}
}

function small(path) {
  if (file(path)?.size < 16384) return readFileSync(path, "utf8").trim();
  throw Error("Missing or invalid local metadata");
}

export function openIndex(home) {
  const config = join(home, ".config/cli-remote");
  const center = small(join(config, "node-id"));
  if (!uuid.test(center) || JSON.parse(small(join(config, "machine.json"))).role !== "center")
    throw Error("This component requires an initialized center");
  const dir = join(home, ".cli-remote/history-web");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.uid !== process.getuid() || stat.mode & 0o077 || dir !== realpathSync(dir))
    throw Error("Unsafe index directory");
  const db = new DatabaseSync(join(dir, "index.sqlite"));
  db.exec(`PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS workers(center TEXT, worker TEXT, hostname TEXT, synced INTEGER, skipped INTEGER,
      PRIMARY KEY(center,worker));
    CREATE TABLE IF NOT EXISTS registrations(center TEXT, worker TEXT, key TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE IF NOT EXISTS sessions(center TEXT, worker TEXT, key TEXT PRIMARY KEY, data TEXT);`);
  return { db, home, center, dir };
}

function workerName(ctx, worker) {
  if (!uuid.test(worker)) throw Error("Invalid worker ID");
  const row = JSON.parse(small(join(ctx.home, ".cli-remote/workers", worker + ".json")));
  if (row.id !== worker || !/^[a-zA-Z0-9_.-]{1,255}$/.test(row.hostname)) throw Error("Unknown worker");
  return row.hostname;
}

function runtime(home) {
  try {
    const root = join(home, ".cli-remote/claude-linux");
    const config = JSON.parse(small(join(home, ".config/cli-remote/claude-runtime.json")));
    const id = small(join(root, ".runtime-id"));
    const base = join(root, ".claude"),
      stat = lstatSync(base);
    const binding = digest(["linux", root, stat.dev, stat.ino, stat.birthtimeMs, config.generation]);
    if (
      config.home === root &&
      config.provider === "linux" &&
      config.identity?.id === id &&
      stat.isDirectory() &&
      realpathSync(base) === base &&
      config.identity.directory === binding &&
      hash.test(id)
    )
      return id;
  } catch {}
}

export function importWorker(ctx, report) {
  const { db, center, home } = ctx;
  const lines = report.trimEnd().split("\n");
  const [header, worker] = lines.shift().split("\t");
  if (header !== "worker" || lines.pop() !== "done") throw Error("Incomplete worker report");
  const hostname = workerName(ctx, worker);
  const paths = new Map(),
    views = new Map(),
    items = new Map();
  let skipped = 0;
  const active = runtime(home);
  for (const line of lines) {
    const [type, backend, scope, value, id, changed] = line.split("\t");
    if (type === "paseo") {
      const a = JSON.parse(backend);
      const match = digest([a.backend, a.cwd, a.id]);
      if (!a.workspaceId || !a.projectId) continue;
      // Never choose arbitrarily between multiple Paseo bindings.
      if (
        views.has(match) &&
        (views.get(match)?.workspaceId !== a.workspaceId || views.get(match)?.projectId !== a.projectId)
      )
        views.set(match, null);
      else views.set(match, a);
      continue;
    }
    if (!["cc", "codex", "grok", "dsh"].includes(backend) || !hash.test(scope)) throw Error("Bad metadata");
    const group = backend + scope;
    if (type === "project") {
      const cwd = Buffer.from(value, "base64").toString();
      if (
        isAbsolute(cwd) &&
        normalize(cwd) === cwd &&
        !cwd.includes("\0") &&
        digest(["center", center, worker, cwd]) === scope
      )
        paths.set(group, cwd);
      continue;
    }
    if (type !== "session") throw Error("Bad worker report");
    const cwd = paths.get(group);
    if (
      !cwd ||
      !uuid.test(id) ||
      !/^\d{1,11}$/.test(changed) ||
      (backend === "cc" ? !active || active !== value : value !== "-")
    ) {
      skipped++;
      continue;
    }
    const key = digest([center, worker, backend, scope, value, id]);
    items.set(key, { key, backend, id, cwd, scope, runtime: value, updated: Number(changed) * 1000 });
  }
  const put = db.prepare("INSERT INTO sessions VALUES (?,?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM sessions WHERE center=? AND worker=?").run(center, worker);
    for (const item of items.values()) {
      const meta = views.get(digest([item.backend, item.cwd, item.id]));
      const data = {
        ...item,
        ambiguous: meta === null,
        project: label(meta?.project) || basename(item.cwd) || "/",
        projectId: label(meta?.projectId),
        workspace: label(meta?.workspace),
        workspaceId: label(meta?.workspaceId),
        title: label(meta?.title),
        model: label(meta?.model),
      };
      put.run(center, worker, item.key, JSON.stringify(data));
    }
    db.prepare("INSERT OR REPLACE INTO workers VALUES (?,?,?,?,?)").run(
      center,
      worker,
      hostname,
      Date.now(),
      skipped,
    );
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { matched: items.size, skipped };
}

// Manual snapshots are replaceable. Automatic registrations survive an older
// snapshot arriving later and never authorize restores on a worker.
function merge(a, b) {
  if (!a) return b;
  const conflict =
    a.ambiguous ||
    b.ambiguous ||
    (a.workspaceId && b.workspaceId && (a.workspaceId !== b.workspaceId || a.projectId !== b.projectId));
  // A later non-Paseo open can advance the session timestamp without
  // supplying any workspace information. Compare view timestamps separately.
  const view =
    b.workspaceId && (!a.workspaceId || (b.viewUpdated ?? b.updated) >= (a.viewUpdated ?? a.updated)) ? b : a;
  return {
    ...a,
    updated: Math.max(a.updated, b.updated),
    viewUpdated: view.viewUpdated ?? view.updated,
    project: conflict ? basename(a.cwd) || "/" : view.project,
    projectId: conflict ? "" : view.projectId,
    workspace: conflict ? "" : view.workspace,
    workspaceId: conflict ? "" : view.workspaceId,
    ambiguous: !!conflict,
    title: a.title || b.title,
    model: a.model || b.model,
  };
}

function pending(ctx, path) {
  const { center, worker, backend, scope, runtime, id, cwd, updated, view } = JSON.parse(small(path));
  if (
    center !== ctx.center ||
    !uuid.test(worker) ||
    !uuid.test(id) ||
    !["cc", "codex", "grok", "dsh"].includes(backend) ||
    !isAbsolute(cwd) ||
    normalize(cwd) !== cwd ||
    cwd.includes("\0") ||
    digest(["center", center, worker, cwd]) !== scope ||
    (backend === "cc" ? !hash.test(runtime) : runtime !== "-") ||
    !Number.isSafeInteger(updated) ||
    updated < 1
  )
    return;
  const hostname = workerName(ctx, worker);
  const key = digest([center, worker, backend, scope, runtime, id]);
  const matched = label(view?.projectId) && label(view?.workspaceId) ? view : undefined;
  const row = {
    key,
    backend,
    id,
    cwd,
    scope,
    runtime,
    updated,
    project: label(matched?.project) || basename(cwd) || "/",
    projectId: label(matched?.projectId),
    workspace: label(matched?.workspace),
    workspaceId: label(matched?.workspaceId),
    title: "",
    model: "",
  };
  return { path, worker, hostname, row };
}

function ingest(ctx) {
  const { db, center } = ctx;
  const dir = join(ctx.dir, "auto");
  let names;
  try {
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid() ||
      realpathSync(dir) !== dir
    )
      return;
    names = readdirSync(dir);
  } catch {
    return;
  }
  const entries = [];
  for (const name of names) {
    if (!name.endsWith(".json") || !uuid.test(name.slice(0, -5))) continue;
    try {
      const entry = pending(ctx, join(dir, name));
      if (entry) entries.push(entry);
    } catch {
      /* Missing worker registration or malformed entry. */
    }
    if (entries.length === 1000) break;
  }
  if (!entries.length) return;
  const find = db.prepare("SELECT data FROM registrations WHERE center=? AND key=?");
  const put = db.prepare("INSERT OR REPLACE INTO registrations VALUES (?,?,?,?)");
  const touch = db.prepare(`INSERT INTO workers VALUES (?,?,?,?,0)
    ON CONFLICT(center,worker) DO UPDATE SET synced=max(workers.synced,excluded.synced),hostname=excluded.hostname`);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { worker, hostname, row } of entries) {
      const previous = find.get(center, row.key);
      const data = merge(previous && JSON.parse(previous.data), row);
      put.run(center, worker, row.key, JSON.stringify(data));
      touch.run(center, worker, hostname, row.updated);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // Each event has a unique name. A crash before cleanup only replays an upsert.
  for (const entry of entries) {
    try {
      unlinkSync(entry.path);
    } catch {}
  }
}

function codexThreads(home) {
  const dir = join(home, ".codex");
  try {
    const fileName = readdirSync(dir)
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    if (!fileName || !file(join(dir, fileName))) return;
    return new DatabaseSync(join(dir, fileName), { readOnly: true });
  } catch {}
}

// Resolve only known native paths. Never accept a path or thread id from HTTP.
function native(home, row, db, active) {
  const { backend, scope, cwd, id } = row;
  if (!uuid.test(id) || !hash.test(scope)) return;
  if (backend === "cc") {
    if (!active || active !== row.runtime) return;
    const dir = digest(["cc", scope, active]);
    if (small(join(home, ".cli-remote/cc-owners", id)) !== dir) return;
    return join(home, ".cli-remote/claude-linux/.claude/projects", dir, id + ".jsonl");
  }
  if (backend === "codex") {
    const thread = db?.prepare("SELECT rollout_path AS path,cwd,model FROM threads WHERE id=?").get(id);
    if (
      !thread ||
      thread.cwd !== cwd ||
      !thread.path.startsWith(join(home, ".codex/sessions") + sep) ||
      normalize(thread.path) !== thread.path ||
      ![id + ".jsonl", id + ".jsonl.zst"].some((s) => thread.path.endsWith(s))
    )
      return;
    row.model ||= label(thread.model);
    return thread.path;
  }
  const dir = join(home, ".cli-remote", backend, scope);
  if (backend === "grok") {
    const key = dir.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-/, "");
    return join(home, ".grok/agent-host/projects", key, "agent-transcripts", id, id + ".jsonl");
  }
  if (backend === "dsh") {
    const key = "-" + dir.replaceAll("/", "-") + "--";
    return join(home, ".dsh/sessions", key, id, "session.v4.jsonl.zstd");
  }
}

export function catalog(ctx, key) {
  const { db, home, center } = ctx;
  const active = runtime(home);
  ingest(ctx);
  const workers = db
    .prepare("SELECT * FROM workers WHERE center=?")
    .all(center)
    .filter((w) => {
      try {
        w.hostname = workerName(ctx, w.worker);
        return true;
      } catch {
        return false;
      }
    });
  const threads = codexThreads(home);
  const sessions = [];
  try {
    const merged = new Map(),
      codex = new Map();
    for (const { worker, key: stored, data } of db
      .prepare("SELECT * FROM sessions WHERE center=? UNION ALL SELECT * FROM registrations WHERE center=?")
      .all(center, center)) {
      const row = JSON.parse(data);
      if (
        digest(["center", center, worker, row.cwd]) !== row.scope ||
        digest([center, worker, row.backend, row.scope, row.runtime, row.id]) !== stored ||
        row.key !== stored ||
        (row.backend === "cc" && active !== row.runtime)
      )
        continue;
      if (row.backend === "codex") {
        // A native thread has one cwd, which can be identical on two workers.
        if (!codex.has(row.id)) codex.set(row.id, stored);
        else if (codex.get(row.id) !== stored) codex.set(row.id, null);
      }
      if (workers.some((w) => w.worker === worker))
        merged.set(stored, { worker, row: merge(merged.get(stored)?.row, row) });
    }
    for (const { worker, row } of merged.values()) {
      if ((key && key !== row.key) || (row.backend === "codex" && !codex.get(row.id))) continue;
      let path;
      try {
        path = native(home, row, threads, active);
      } catch {}
      const stat = path && file(path);
      if (key) {
        if (!stat?.size) return;
        const { dev, ino, birthtimeNs } = stat;
        return { path, backend: row.backend, identity: { dev, ino, birthtimeNs } };
      }
      const { scope, runtime, viewUpdated, ...info } = row;
      sessions.push({
        ...info,
        worker,
        available: !!stat?.size,
        updated: Math.max(row.updated, Number(stat?.mtimeMs || 0)),
      });
    }
    if (!key) return { workers, sessions: sessions.sort((a, b) => b.updated - a.updated) };
  } finally {
    threads?.close();
  }
}
