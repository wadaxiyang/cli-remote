import { nightlyView } from "./nightly.js";
const $ = (id) => document.getElementById(id);
const names = { cc: "Claude Code", codex: "Codex", grok: "Grok Build", dsh: "DeepSeek" };
const paths = {
  moon: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z",
  all: "M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v6H3zM14 15h7v6h-7z",
  worker: "M3 4h18v6H3zM3 14h18v6H3zM6 7h1M6 17h1",
  project: "M3 6v13h18V7H11L9 4H3z",
  workspace: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4",
  session: "M4 4h16v13H9l-5 4zM8 9h8M8 13h5",
};
function el(tag, value, cls) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (cls) node.className = cls;
  return node;
}
function icon(kind) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", paths[kind]);
  for (const [k, v] of Object.entries({
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    stroke: "currentColor",
    "stroke-width": 1.7,
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
    fill: "none",
  }))
    svg.setAttribute(k, v);
  svg.append(path);
  return svg;
}
const date = (t) => new Date(t).toLocaleDateString("sv-SE");
const clock = (t) =>
  new Date(t).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
const title = (s) => s.title || names[s.backend] + " · " + s.id.slice(0, 8);
const space = (s) => (s.ambiguous ? "工作区归属冲突" : s.workspace || s.workspaceId || "未关联工作区");
const projectKey = (s) => JSON.stringify([s.worker, s.projectId || s.cwd]);
const spaceKey = (s) => JSON.stringify([projectKey(s), s.workspaceId, !!s.ambiguous]);
const group = (items, key) => {
  const map = new Map();
  for (const item of items) {
    const id = key(item);
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(item);
  }
  return map;
};
history.replaceState(null, "", "/");
const direct = document.body.dataset.access === "guest";
const storageKey = "cli-remote.web.login";
let token = "",
  expiry;
function savedToken() {
  try {
    return localStorage.getItem(storageKey) || "";
  } catch {
    return "";
  }
}
$("lock").hidden = direct;
if (document.body.dataset.access === "setup") {
  $("credentials").hidden = true;
  $("login-title").textContent = "首次设置";
  $("welcome").textContent = "在中心机终端运行 cli-remote web passwd，设置用户名和密码后刷新本页。";
} else if (!direct) {
  token = savedToken();
  window.addEventListener("storage", (event) => {
    if (event.key && event.key !== storageKey) return;
    if (!savedToken()) lock();
    else if (token !== savedToken()) location.reload();
  });
}
const nightly = nightlyView({ $, el, api });
let sessions = [],
  workers = [],
  page = 0,
  filter = {},
  request,
  epoch = 0;
const size = 12;
function lock(reason = "", revoke = true) {
  clearTimeout(expiry);
  if (revoke && token && savedToken() === token) localStorage.removeItem(storageKey);
  epoch++;
  token = "";
  $("nav").classList.remove("show");
  $("access-mode").textContent = $("access-mode").title = "";
  $("login").reset();
  request?.abort();
  nightly.clear();
  $("reader").close();
  sessions = [];
  workers = [];
  filter = {};
  page = 0;
  for (const id of [
    "rows",
    "detail",
    "messages",
    "tree",
    "heading",
    "crumb",
    "metrics",
    "subtitle",
    "note",
    "count",
  ])
    $(id).replaceChildren();
  $("search").value = "";
  $("shell").hidden = true;
  $("gate").hidden = false;
  $("error").textContent = reason;
}
async function api(path, signal, data) {
  const session = token;
  const response = await fetch("/api/" + path, {
    headers: direct
      ? {}
      : { Authorization: "Bearer " + session, ...(data && { "Content-Type": "application/json" }) },
    ...(data && { method: "POST", body: JSON.stringify(data) }),
    cache: "no-store",
    signal,
  });
  if (response.status === 401 && session === token) {
    if (direct) location.reload();
    else lock("登录已过期，请重新登录。");
  }
  if (!response.ok) {
    if (response.status === 400) throw Error((await response.json()).error);
    throw Error("服务不可用，请检查中心机和访问权限。");
  }
  return response.json();
}
function choose(selection) {
  if (nightly.visible() && !nightly.leave()) return;
  filter = selection;
  page = 0;
  $("nav").classList.remove("show");
  render();
  window.scrollTo(0, 0);
}
function nav(kind, text, count, selection) {
  const btn = el("button", null, kind);
  btn.append(icon(kind), el("span", text), el("small", count));
  btn.title = selection.path || text;
  if ((filter.id || "") === (selection.id || "")) btn.classList.add("selected");
  btn.onclick = () => choose(selection);
  $("tree").append(btn);
}
function navigation() {
  $("tree").replaceChildren();
  nav("all", "全部会话", sessions.length, {});
  if (!direct) {
    const btn = el("button");
    btn.append(icon("moon"), el("span", "夜间任务"));
    btn.onclick = () => {
      $("nav").classList.remove("show");
      if (nightly.visible()) return;
      $("tree").querySelector(".selected")?.classList.remove("selected");
      btn.classList.add("selected");
      nightly.show();
    };
    $("tree").append(btn);
  }
  $("tree").append(el("h4", "工作机与项目"));
  for (const w of workers) {
    const rows = sessions.filter((s) => s.worker === w.worker);
    const base = { worker: w.worker, id: w.worker, label: w.hostname };
    nav("worker", w.hostname, rows.length, base);
    if (workers.length > 1 && w.worker !== filter.worker) continue;
    for (const [key, items] of group(rows, projectKey)) {
      const s = items[0];
      const project = { ...base, project: key, id: key, label: s.project, path: s.cwd };
      nav("project", s.project, items.length, project);
      if (filter.project !== key) continue;
      for (const [id, children] of group(items, spaceKey)) {
        nav("workspace", space(children[0]), children.length, {
          ...project,
          id,
          space: id,
          label: space(children[0]),
          path: children[0].cwd,
        });
        $("tree").lastChild.classList.add("space");
      }
    }
  }
}
function metric(kind, label, value) {
  const div = el("div", null, "metric"),
    image = el("span", null, "mark"),
    box = el("div", label);
  image.append(icon(kind));
  box.append(el("strong", value));
  div.append(image, box);
  $("metrics").append(div);
}
function cell(a, b) {
  const div = el("div", null, "cell");
  div.append(el("b", a));
  if (b) div.append(el("small", b));
  div.title = [a, b].filter(Boolean).join(" · ");
  return div;
}
function render() {
  navigation();
  const scope = sessions.filter(
    (s) =>
      (!filter.worker || s.worker === filter.worker) &&
      (!filter.project || filter.project === projectKey(s)) &&
      (!filter.space || filter.space === spaceKey(s)),
  );
  $("heading").textContent = $("crumb").textContent = filter.label || "全部会话";
  const synced = workers.map((w) => w.synced);
  $("subtitle").textContent =
    filter.path ||
    (synced.length
      ? "中心机只读索引　·　最近同步 " + new Date(Math.max(...synced)).toLocaleString("zh-CN")
      : "等待中心机同步工作机索引");
  $("metrics").replaceChildren();
  metric("session", "会话", scope.length);
  metric("worker", "工作机", filter.worker ? 1 : workers.length);
  metric("project", "项目", group(scope, projectKey).size);
  metric(
    "workspace",
    "已关联工作区",
    group(
      scope.filter((s) => s.workspaceId),
      spaceKey,
    ).size,
  );
  const query = $("search").value.trim().toLowerCase(),
    backend = $("backend").value;
  const rows = scope.filter(
    (s) =>
      (!backend || backend === s.backend) &&
      [s.title, s.id, s.project, s.workspace, s.workspaceId, s.cwd, s.hostname, s.model, names[s.backend]]
        .join(" ")
        .toLowerCase()
        .includes(query),
  );
  if ($("order").value === "old") rows.reverse();
  $("rows").replaceChildren();
  const total = Math.max(1, Math.ceil(rows.length / size));
  page = Math.min(page, total - 1);
  for (const s of rows.slice(page * size, (page + 1) * size)) {
    const row = el("button", null, "row");
    const name = el("div", null, "title");
    const summary = cell(
      title(s),
      [names[s.backend], s.model, !s.available && "仅索引"].filter(Boolean).join(" · "),
    );
    summary.append(el("small", s.project + " / " + space(s), "mobile-project"));
    name.append(
      el("span", { cc: "✳", codex: "⌘", grok: "G", dsh: "D" }[s.backend], "mark " + s.backend),
      summary,
    );
    const project = cell(s.project, space(s));
    project.title = s.cwd;
    row.append(
      name,
      project,
      cell(s.hostname),
      cell(date(s.updated), clock(s.updated)),
      el("span", "›", "arrow"),
    );
    row.onclick = () => open(s);
    $("rows").append(row);
  }
  if (!rows.length)
    $("rows").append(el("div", scope.length ? "没有符合筛选条件的会话" : "暂无已核验的会话", "empty"));
  $("count").textContent = "共 " + rows.length + " 条会话";
  $("pages").hidden = total === 1;
  $("page").textContent = page + 1 + " / " + total;
  $("prev").disabled = !page;
  $("next").disabled = page === total - 1;
  const unknown = workers
    .filter((w) => !filter.worker || w.worker === filter.worker)
    .reduce((n, w) => n + w.skipped, 0);
  $("note").textContent = unknown ? "另有 " + unknown + " 条记录未通过归属核验，未列入当前中心机档案。" : "";
}
async function open(s) {
  request?.abort();
  const { signal } = (request = new AbortController());
  $("detail").replaceChildren(
    el("strong", title(s)),
    el("p", [s.hostname, s.project, space(s), names[s.backend], s.model].filter(Boolean).join("  /  ")),
    el("p", s.cwd),
    el("p", s.id),
  );
  const view = $("messages");
  view.replaceChildren(
    el("p", s.available ? "正在读取中心机记录…" : "仅索引 · 当前没有可读取的原生文本记录。", "empty"),
  );
  $("reader").showModal();
  if (!s.available) return;
  try {
    const data = await api("sessions/" + s.key, signal);
    if (signal.aborted) return;
    view.replaceChildren();
    if (!data.messages?.length)
      view.append(
        el(
          "p",
          data.error === "size"
            ? "记录超过 32 MiB，未加载正文。"
            : data.error === "changed"
              ? "记录文件或归属已变化，未加载正文。请刷新列表。"
              : "没有可展示的用户或助手文本。",
          "empty",
        ),
      );
    for (const m of data.messages || []) {
      const block = el("div", null, "msg " + m.role);
      const time = Date.parse(m.time);
      block.append(
        el(
          "b",
          (m.role === "user" ? "你" : names[s.backend]) + (Number.isFinite(time) ? "　" + clock(time) : ""),
        ),
        el("div", m.text),
      );
      view.append(block);
    }
    if (data.skipped) view.append(el("p", "跳过 " + data.skipped + " 条不完整记录。"));
    view.scrollTop = 0;
  } catch {
    if (!signal.aborted) view.replaceChildren(el("p", "无法读取原生记录。请检查文件、格式及归属。", "empty"));
  }
}
async function refresh() {
  const id = ++epoch;
  $("refresh").disabled = true;
  try {
    const data = await api("index");
    if (epoch !== id) return;
    if (!direct) {
      $("access-mode").textContent = $("access-mode").title = data.login.username;
      clearTimeout(expiry);
      expiry = setTimeout(() => lock("登录已过期，请重新登录。"), data.login.remaining);
    }
    workers = data.workers;
    sessions = data.sessions.map((s) => ({
      ...s,
      hostname: workers.find((w) => w.worker === s.worker).hostname,
    }));
    $("gate").hidden = true;
    $("shell").hidden = false;
    const worker = workers.find((w) => w.worker === filter.worker);
    if (!worker) filter = {};
    else if (filter.project) {
      const project = sessions.find((s) => projectKey(s) === filter.project);
      const workspace = filter.space && sessions.find((s) => spaceKey(s) === filter.space);
      if (!project) filter = { worker: worker.worker, id: worker.worker, label: worker.hostname };
      else if (!workspace)
        filter = {
          ...filter,
          space: undefined,
          id: filter.project,
          label: project.project,
          path: project.cwd,
        };
      else filter = { ...filter, label: space(workspace), path: workspace.cwd };
    }
    if (!nightly.visible()) render();
  } catch {
    if (epoch === id) {
      const message = "无法读取索引，请检查服务和 SSH 转发。";
      if (!direct) lock(message, false);
      else {
        $("shell").hidden = false;
        $("subtitle").textContent = message;
      }
    }
  } finally {
    $("refresh").disabled = false;
  }
}
$("login").onsubmit = async (event) => {
  event.preventDefault();
  $("sign-in").disabled = true;
  $("error").textContent = "";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: $("username").value, password: $("secret").value }),
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "登录失败，请重试。");
    token = result.token;
    try {
      localStorage.setItem(storageKey, token);
    } catch {}
    $("login").reset();
    await refresh();
  } catch (error) {
    $("error").textContent = error.message;
  } finally {
    $("sign-in").disabled = false;
  }
};
$("lock").onclick = async () => {
  const session = token;
  lock();
  try {
    await fetch("/api/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + session },
      body: "{}",
    });
  } catch {}
};
$("refresh").onclick = () => (nightly.visible() ? nightly.refresh() : refresh());
$("menu").onclick = () => $("nav").classList.add("show");
$("nav").onclick = (e) => {
  if (e.clientX > $("nav").offsetWidth) $("nav").classList.remove("show");
};
document.addEventListener("click", (e) => {
  if (!e.target.closest("aside,#menu")) $("nav").classList.remove("show");
});
$("close").onclick = () => $("reader").close();
$("reader").onclose = () => {
  request?.abort();
  $("messages").replaceChildren();
  $("detail").replaceChildren();
};
$("reader").onclick = (e) => {
  if (e.target === $("reader")) $("reader").close();
};
$("prev").onclick = () => {
  page--;
  render();
};
$("next").onclick = () => {
  page++;
  render();
};
for (const id of ["search", "backend", "order"])
  $(id).oninput = () => {
    page = 0;
    render();
  };
function updateList() {
  if (nightly.visible()) return;
  if ((direct || token) && !document.hidden && !$("reader").open && !$("refresh").disabled) refresh();
}
setInterval(updateList, 30000);
document.addEventListener("visibilitychange", updateList);
if (direct || token) refresh();
else lock();
