import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { workspace } from "./workspace.mjs";
import { shanghaiDay, currentWindow, due, dayMs } from "./public/schedule.js";

export const defaults = {
  enabled: false,
  start: "02:00",
  end: "06:00",
  model: "sonnet",
  minutes: 15,
  limit: 5,
  fiveHour: 50,
  weekly: 30,
  pauseBusy: true,
  retention: 30,
};
const clock = (value) => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const model = (value) => ["sonnet", "opus", "haiku"].includes(value);
const integer = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const bool = (v) => typeof v === "boolean";
export class TaskError extends Error {}
function check(ok, message = "请检查任务内容和设置。") {
  if (!ok) throw new TaskError(message);
}
function settings(v) {
  check(
    v &&
      bool(v.enabled) &&
      clock(v.start) &&
      clock(v.end) &&
      v.start !== v.end &&
      model(v.model) &&
      integer(v.minutes, 1, 120) &&
      integer(v.limit, 1, 50) &&
      integer(v.fiveHour, 0, 100) &&
      integer(v.weekly, 0, 100) &&
      bool(v.pauseBusy) &&
      integer(v.retention, 1, 365),
  );
  return Object.fromEntries(Object.keys(defaults).map((k) => [k, v[k]]));
}
function inWindow(time, s) {
  return !time || (s.start < s.end ? time >= s.start && time < s.end : time >= s.start || time < s.end);
}
function validate(ctx, t, s, previous, now) {
  check(
    t &&
      typeof t.name === "string" &&
      t.name.trim() &&
      t.name.length <= 100 &&
      ["once", "daily", "weekly", "interval"].includes(t.frequency) &&
      (t.time === "" || clock(t.time)) &&
      (t.model === "" || model(t.model)) &&
      (t.minutes === null || integer(t.minutes, 1, 120)) &&
      bool(t.keep) &&
      Array.isArray(t.prompts) &&
      integer(t.prompts.length, 1, 12) &&
      t.prompts.every((p) => typeof p === "string" && p.trim() && p.length <= 16000 && !p.includes("\0")),
  );
  check(Buffer.byteLength(JSON.stringify(t.prompts)) <= 56000, "提示词合计不能超过 56 KB。");
  check(inWindow(t.time, s), "指定时间须在全局执行窗口内。");
  if (t.frequency === "weekly")
    check(
      Array.isArray(t.days) && integer(t.days.length, 1, 7) && t.days.every((d) => integer(d, 0, 6)),
      "请选择星期。",
    );
  if (t.frequency === "interval") check(integer(t.interval, 1, 365));
  const search = t.search ?? previous?.search ?? false;
  check(bool(search));
  let folder;
  try {
    folder = workspace(ctx.home, t.directory ?? previous?.directory ?? "");
  } catch {
    throw new TaskError("请选择中心机当前用户拥有且可读写的已有目录。请使用真实绝对路径或 ~/ 路径，避开主目录、配置目录和符号链接。");
  }
  const directory = folder?.path ?? "", directoryId = folder?.id ?? "";
  const same = (previous?.directoryId ?? "") === directoryId && (previous?.search ?? false) === search;
  return {
    directory,
    directoryId,
    search,
    id: previous?.id ?? randomUUID(),
    name: t.name.trim(),
    model: t.model,
    time: t.time,
    minutes: t.minutes,
    prompts: t.prompts.map((p) => p.trim()),
    frequency: t.frequency,
    keep: t.keep && t.frequency !== "once",
    days: t.frequency === "weekly" ? [...new Set(t.days)] : [],
    interval: t.frequency === "interval" ? t.interval : 1,
    anchor: previous?.frequency === t.frequency ? previous.anchor : currentWindow(now, s).day,
    paused: previous?.paused ?? false,
    session: t.keep && same && t.frequency !== "once" ? (previous?.session ?? null) : null,
  };
}

// Allow the owner to stage inputs before the first scheduled run. Only server-generated
// IDs reach here. The daemon independently validates the path again on every turn.
function createDirectory(ctx, task) {
  const root = join(ctx.home, ".cli-remote/nightly");
  const center = join(root, ctx.center);
  for (const path of [root, center]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const st = lstatSync(path);
    check(
      st.isDirectory() && realpathSync(path) === path && st.uid === process.getuid() && !(st.mode & 0o077),
      "请检查中心机夜间任务目录权限。",
    );
  }
  const dir = join(center, task.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  check(st.isDirectory() && realpathSync(dir) === dir && st.uid === process.getuid() && !(st.mode & 0o077),
    "请检查任务独立目录权限。");
}

// Keep both halves of the socket open. Disconnect means cancel, never reconnect and resubmit.
export async function execute(ctx, job, signal, progress) {
  const socket = connect({ path: join(ctx.home, ".cli-remote/daemon.sock"), signal });
  let pending = "",
    started = false;
  socket.setEncoding("utf8");
  socket.setTimeout((job.minutes * 60 + 20) * 1000, () => socket.destroy());
  try {
    socket.write(JSON.stringify({ nightly: job }) + "\n");
    for await (const chunk of socket) {
      pending += chunk;
      if (pending.length > 2200000) break;
      let pos;
      while ((pos = pending.indexOf("\n")) >= 0) {
        const event = JSON.parse(pending.slice(0, pos));
        pending = pending.slice(pos + 1);
        if (event.started === true && !started) started = true;
        else if (started && typeof event.result === "string") progress(event.result);
        else if (event.failed || event.blocked || (started && event.session)) return { ...event, started };
        else if (!started && event.type === "error" && event.code === "refused") return { blocked: "daemon" };
        else return { failed: "interrupted" };
      }
    }
  } catch (error) {
    if (["ECONNREFUSED", "ENOENT"].includes(error.code)) return { blocked: "daemon" };
  } finally {
    socket.destroy();
  }
  return { failed: "interrupted" };
}

export function openNightly(ctx, run = execute, clockNow = Date.now) {
  const db = new DatabaseSync(join(ctx.dir, "nightly.sqlite")),
    center = ctx.center;
  db.exec(`PRAGMA busy_timeout=4000;
    CREATE TABLE IF NOT EXISTS queue(center TEXT PRIMARY KEY, revision INTEGER, data TEXT);
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, center TEXT, task TEXT, night TEXT,
      started INTEGER, ended INTEGER, pid INTEGER, state TEXT, name TEXT, model TEXT, report TEXT);
    CREATE INDEX IF NOT EXISTS byNight ON runs(center,night,task);
    CREATE UNIQUE INDEX IF NOT EXISTS active ON runs(center) WHERE state='running';`);
  const sql = (query) => db.prepare(query);
  sql("INSERT OR IGNORE INTO queue VALUES(?,0,?)").run(
    center,
    JSON.stringify({ settings: defaults, tasks: [] }),
  );
  function read() {
    const row = sql("SELECT * FROM queue WHERE center=?").get(center);
    return { ...JSON.parse(row.data), revision: row.revision };
  }
  function save({ settings, tasks }) {
    sql("UPDATE queue SET data=?, revision=revision+1 WHERE center=?").run(
      JSON.stringify({ settings, tasks }),
      center,
    );
  }
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn(read());
      db.exec("COMMIT");
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  const running = () => sql("SELECT id,task,pid FROM runs WHERE center=? AND state='running'").get(center);
  let active,
    blocked = "",
    retry = 0,
    timer,
    closing = false;
  function recover() {
    const row = running();
    if (!row || row.id === active?.id) return;
    try {
      process.kill(row.pid, 0);
      return;
    } catch (e) {
      if (e.code !== "ESRCH") return;
    }
    finish(row, { failed: "interrupted" });
  }
  function finish(row, event) {
    transaction((q) => {
      if (running()?.id !== row.id) return;
      const t = q.tasks.find((x) => x.id === row.task);
      if (event.blocked && !event.started) {
        sql("DELETE FROM runs WHERE id=?").run(row.id);
        blocked = event.blocked;
        retry = clockNow() + (event.blocked === "busy" ? 60000 : 900000);
        return;
      }
      const state = event.session ? "done" : event.failed || event.blocked || "interrupted";
      sql("UPDATE runs SET state=?,ended=? WHERE id=?").run(state, clockNow(), row.id);
      if (t) {
        if (t.frequency === "once" && state === "done") q.tasks = q.tasks.filter((x) => x !== t);
        else if (state !== "done") t.paused = true;
        else t.session = t.keep ? event.session : null;
      }
      save(q);
    });
  }
  function claim(q, t, window, manual) {
    const s = q.settings,
      id = randomUUID(),
      controller = new AbortController();
    const row = { id, task: t.id },
      results = [],
      selected = t.model || s.model;
    const job = {
      center,
      task: t.id,
      prompts: t.prompts.map((p) => p.replaceAll("{{date}}", shanghaiDay(clockNow()))),
      ...(t.directory && { directory: t.directory, directoryId: t.directoryId }),
      ...(t.search && { search: true }),
      resume: t.keep ? t.session : null,
      model: selected,
      minutes: t.minutes || s.minutes,
      fiveHour: s.fiveHour,
      weekly: s.weekly,
      pauseBusy: s.pauseBusy,
      deadline: manual ? null : window.end,
    };
    sql("INSERT INTO runs VALUES(?,?,?,?,?,NULL,?,'running',?,?,?)").run(
      id,
      center,
      t.id,
      window.day,
      clockNow(),
      process.pid,
      t.name,
      selected,
      JSON.stringify({ prompts: job.prompts, results }),
    );
    blocked = "";
    retry = 0;
    const progress = (text) => {
      results.push(text);
      sql("UPDATE runs SET report=? WHERE id=?").run(JSON.stringify({ prompts: job.prompts, results }), id);
    };
    // The caller starts the job only after the durable claim commits.
    return () => {
      active = { id, controller };
      active.promise = Promise.resolve()
        .then(() => run(ctx, job, controller.signal, progress))
        .catch(() => ({ failed: "interrupted" }))
        .then((result) =>
          finish(row, controller.signal.aborted ? { failed: closing ? "interrupted" : "cancelled" } : result),
        )
        .catch(() => {
          blocked = "storage";
        })
        .finally(() => {
          active = undefined;
        });
    };
  }
  function tick() {
    if (closing || active) return;
    recover();
    const now = clockNow(),
      { settings: s } = read();
    sql("DELETE FROM runs WHERE center=? AND ended<? AND night<?").run(
      center,
      now - s.retention * dayMs,
      currentWindow(now, s).day,
    );
    if (!s.enabled || now < retry || running()) return;
    const start = transaction((q) => {
      const window = currentWindow(now, q.settings);
      if (!q.settings.enabled || now < window.start || running()) return;
      const ran = sql("SELECT task FROM runs WHERE center=? AND night=?").all(center, window.day);
      if (ran.length >= q.settings.limit) {
        blocked = "limit";
        return;
      }
      const task = q.tasks.find(
        (t) => !t.paused && !ran.some((r) => r.task === t.id) && due(t, window) <= now,
      );
      if (task) return claim(q, task, window, false);
      blocked = "";
    });
    start?.();
    return active?.promise;
  }
  function change(data) {
    check(data && typeof data === "object");
    const start = transaction((q) => {
      check(data.revision === q.revision, "任务列表已更新，请刷新后重试。");
      const t = q.tasks.find((x) => x.id === data.id),
        row = running();
      if (data.action === "cancel") {
        check(active && active.id === data.id, "任务已结束或由其他服务管理。");
        active.controller.abort();
        return;
      }
      if (data.action === "settings") {
        const next = settings(data.settings);
        check(
          q.tasks.every((x) => inWindow(x.time, next)),
          "有任务的指定时间超出新窗口，请先修改任务。",
        );
        q.settings = next;
      } else {
        if (data.action !== "create") check(t && row?.task !== t.id, "任务不存在或正在执行。");
        switch (data.action) {
          case "create": {
            check(q.tasks.length < 100, "最多保存 100 个任务。");
            const task = validate(ctx, data.task, q.settings, null, clockNow());
            if (!task.directory) createDirectory(ctx, task);
            q.tasks.push(task);
            break;
          }
          case "edit": {
            const next = validate(ctx, data.task, q.settings, t, clockNow());
            if (t.directory && !next.directory) createDirectory(ctx, next);
            Object.assign(t, next);
            break;
          }
          case "pause":
            t.paused = !t.paused;
            break;
          case "delete":
            q.tasks = q.tasks.filter((x) => x !== t);
            break;
          case "move": {
            const to = q.tasks.findIndex((x) => x.id === data.to);
            check(to >= 0 && (q.tasks[to].frequency === "once") === (t.frequency === "once"));
            q.tasks.splice(q.tasks.indexOf(t), 1);
            q.tasks.splice(to, 0, t);
            break;
          }
          case "run": {
            check(!active && !row, "已有任务在运行。");
            const window = currentWindow(clockNow(), q.settings);
            const count = sql("SELECT count(*) AS n FROM runs WHERE center=? AND night=?").get(
              center,
              window.day,
            );
            check(count.n < q.settings.limit, "已达到每晚任务上限。");
            return claim(q, t, window, true);
          }
          default:
            throw new TaskError("未知操作。");
        }
      }
      q.tasks.sort((a, b) => Number(b.frequency === "once") - Number(a.frequency === "once"));
      save(q);
      blocked = "";
      retry = 0;
    });
    start?.();
  }
  return {
    change,
    tick,
    snapshot() {
      const q = read();
      return {
        ...q,
        center,
        blocked,
        tasks: q.tasks.map(({ session, directoryId, ...rest }) => rest),
        runs: sql(
          "SELECT id,task,started,ended,state,name,model FROM runs WHERE center=? ORDER BY started DESC LIMIT 200",
        ).all(center),
      };
    },
    report(id) {
      const row = sql("SELECT report FROM runs WHERE center=? AND id=?").get(center, id);
      check(row, "找不到执行记录。");
      return JSON.parse(row.report);
    },
    start() {
      const poll = () => {
        try {
          tick();
        } catch {
          blocked = "storage";
        }
      };
      timer = setInterval(poll, 15000);
      timer.unref();
      poll();
    },
    async close() {
      clearInterval(timer);
      closing = true;
      active?.controller.abort();
      await active?.promise;
      db.close();
    },
  };
}
