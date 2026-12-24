import { cities, currentWindow, windowFor, instant, shanghaiDay, dayMs } from "./schedule.js";

const models = { sonnet: "Sonnet", opus: "Opus", haiku: "Haiku" };
const frequency = { once: "仅一次", daily: "每天", weekly: "每周指定日期", interval: "每隔 N 天" };
const weekdays = [..."日一二三四五六"];
const states = {
  running: "正在执行",
  done: "已完成",
  interrupted: "连接中断，需人工检查",
  cancelled: "已取消",
  timeout: "执行超时",
  runtime: "执行环境或会话不可用",
  claude: "Claude 执行失败或权限不足",
  usage: "无法确认额度或登录状态",
  quota: "达到额度保留线",
  busy: "等待其他会话结束",
  daemon: "请检查 cli-remoted 是否在线并已升级",
  storage: "无法更新任务数据库",
  limit: "已达到每晚任务上限",
  invalid: "请检查中心机绑定和任务参数",
  window: "已过执行窗口",
};
const local = (ms) => new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const path = (center, id) => "~/.cli-remote/nightly/" + center + "/" + id;

export function nightlyView({ $, el, api }) {
  const panel = $("nightly"),
    jobs = $("jobs"),
    dialog = $("job-dialog"),
    content = $("job-content");
  let reportRequest = 0;
  let data,
    view = "once",
    epoch = 0,
    dirty = false,
    saving = false,
    drag;
  const visible = () => !panel.hidden;
  function clear() {
    epoch++;
    dialog.close();
    content.replaceChildren();
    jobs.replaceChildren();
    data = undefined;
    saving = false;
    dirty = false;
    $("schedule-info").textContent = $("job-error").textContent = "";
    panel.hidden = true;
    $("archive").hidden = false;
    $("area").textContent = "会话档案";
  }
  function leave() {
    if (dirty && !confirm("放弃尚未保存的设置？")) return false;
    clear();
    return true;
  }
  function show() {
    $("archive").hidden = true;
    $("area").textContent = "中心机";
    panel.hidden = false;
    $("new-task").disabled = true;
    $("crumb").textContent = "夜间任务";
    window.scrollTo(0, 0);
    refresh();
  }
  function notify(message = "") {
    $("job-error").classList.remove("saved");
    (dialog.open ? $("job-feedback") : $("job-error")).textContent = message;
  }
  async function refresh(change) {
    if (saving || (!change && dirty && !confirm("放弃尚未保存的设置并刷新？"))) return;
    const id = ++epoch;
    saving = !!change;
    try {
      const next = await api("nightly", undefined, change && { ...change, revision: data.revision });
      if (id !== epoch || !visible()) return;
      if (change) dialog.close();
      else if (dialog.open) return;
      if (change?.action === "run") view = "runs";
      data = next;
      dirty = false;
      notify();
      render();
      if (change?.action === "settings") {
        notify("设置已保存。");
        $("job-error").classList.add("saved");
      }
    } catch (e) {
      if (id === epoch) notify(e.message);
    } finally {
      if (id === epoch) saving = false;
    }
  }
  function switchTo(next) {
    if (!data || saving || (dirty && !confirm("放弃尚未保存的设置？"))) return;
    dirty = false;
    view = next;
    notify();
    render();
  }
  for (const btn of $("tabs").children) btn.onclick = () => switchTo(btn.dataset.view);
  $("job-close").onclick = () => dialog.close();
  dialog.onclose = () => content.replaceChildren();
  $("new-task").onclick = () => editor();
  setInterval(() => {
    if (visible() && data && !document.hidden && !dialog.open && !saving && !drag && view !== "settings")
      refresh();
  }, 10000);
  function button(text, click, cls) {
    const b = el("button", text, cls);
    b.type = "button";
    b.onclick = click;
    return b;
  }
  function input(type, value, min, max) {
    const n = el("input");
    n.type = type;
    if (type === "checkbox") n.checked = value;
    else n.value = value ?? "";
    if (min != null) n.min = min;
    if (max != null) n.max = max;
    return n;
  }
  function select(choices, value) {
    const n = el("select");
    for (const [k, v] of Object.entries(choices)) n.append(new Option(v, k));
    n.value = value;
    return n;
  }
  function field(title, control) {
    const label = el("label");
    if (control.type === "checkbox") {
      label.className = "check";
      label.append(control, title);
    } else label.append(title, control);
    return label;
  }
  function group(...nodes) {
    const div = el("div", null, "fields");
    div.append(...nodes);
    return div;
  }
  function modal(title) {
    reportRequest++;
    $("job-title").textContent = title;
    const note = el("p");
    note.id = "job-feedback";
    note.setAttribute("role", "alert");
    content.replaceChildren(note);
    dialog.showModal();
    dialog.scrollTop = 0;
  }
  function preview(box, day, start, end) {
    box.replaceChildren();
    if (!day || !start || end === start || end === null) {
      box.append(el("p", "请选择有效日期和不同的起止时间。"));
      return;
    }
    const w = windowFor(day, { start, end: end || start });
    const left = cities(w.start),
      right = end ? cities(w.end) : null;
    const format = (p, base) =>
      p.day + " " + p.week + " " + p.time + (p.day === base ? "" : p.day < base ? " · 前一天" : " · 次日");
    for (const [i, city] of ["上海", "洛杉矶", "多伦多"].entries()) {
      const line = el("div", null, "zone");
      const name = el("b", city);
      name.append(
        el("small", left[i].zone + (right && right[i].zone !== left[i].zone ? " → " + right[i].zone : "")),
      );
      const first = el("span", format(left[i], day));
      if (right) first.prepend(el("small", "开始"));
      line.append(name, first);
      if (right) {
        const last = el("span", format(right[i], shanghaiDay(w.end)));
        last.prepend(el("small", "截止"));
        line.append(last);
      }
      box.append(line);
    }
  }
  function settings() {
    const s = data.settings,
      form = el("form", null, "sheet");
    const enabled = input("checkbox", s.enabled),
      start = input("time", s.start),
      end = input("time", s.end);
    const day = input("date", currentWindow(Date.now(), s).day, "2000-01-01", "2099-12-31");
    const box = el("div", null, "preview");
    let picked = false;
    const update = (event) => {
      if (event?.target === day) picked = true;
      if (!picked && start.value && end.value) {
        day.value = currentWindow(Date.now(), { start: start.value, end: end.value }).day;
      }
      preview(box, day.value, start.value, end.value || null);
    };
    for (const c of [start, end, day]) c.oninput = update;
    const model = select(models, s.model),
      minutes = input("number", s.minutes, 1, 120),
      limit = input("number", s.limit, 1, 50);
    const five = input("number", s.fiveHour, 0, 100),
      week = input("number", s.weekly, 0, 100),
      retention = input("number", s.retention, 1, 365);
    const busy = input("checkbox", s.pauseBusy);
    form.append(
      field("启用自动调度", enabled),
      el("h2", "执行窗口 · Asia/Shanghai"),
      group(field("开始时间", start), field("停止启动新任务", end), field("预览日期（上海）", day)),
      box,
      el("p", "以窗口开始日计算星期。结束时间早于开始时间时跨至次日，北美时间自动切换夏令时。"),
      el("h2", "执行与额度保护"),
      group(
        field("默认模型", model),
        field("超时（分钟）", minutes),
        field("每晚最多任务", limit),
        field("五小时保留（%）", five),
        field("每周保留（%）", week),
        field("执行记录保留（天）", retention),
      ),
      field("其他会话忙碌时暂停启动", busy),
      el("p", "每轮前检查额度。额度未知或低于保留要求时停止。任务文件和 Claude 原生历史独立保留。"),
      el("button", "保存设置", "primary"),
    );
    form.oninput = (e) => {
      if (e.target !== day) dirty = true;
    };
    form.onsubmit = (e) => {
      e.preventDefault();
      refresh({
        action: "settings",
        settings: {
          enabled: enabled.checked,
          start: start.value,
          end: end.value,
          model: model.value,
          minutes: +minutes.value,
          limit: +limit.value,
          fiveHour: +five.value,
          weekly: +week.value,
          pauseBusy: busy.checked,
          retention: +retention.value,
        },
      });
    };
    for (const control of form.querySelectorAll('input[type="number"],input[type="time"]'))
      control.required = true;
    jobs.append(form);
    update();
  }
  function editor(t, copy = false) {
    const edit = t && !copy;
    modal(edit ? "编辑任务" : copy ? "复制任务" : "新建任务");
    const form = el("form", null, "sheet");
    const name = input("text", t ? t.name + (copy ? " · 副本" : "") : "");
    name.required = true;
    name.maxLength = 100;
    const directory = input("text", edit ? t.directory : "");
    directory.maxLength = 4096;
    directory.spellcheck = false;
    directory.autocomplete = "off";
    directory.placeholder = "留空使用独立目录，或填写绝对路径、~/project/…";
    const hint = el("p");
    const syncDirectory = () => {
      hint.textContent = directory.value.trim()
        ? "任务可以读写该目录内的文件。更换目录或切换联网权限会开始新会话，原文件保留。"
        : edit ? "独立目录　" + path(data.center, t.id) : "保存后自动创建独立目录，复制任务不会复制文件。";
    };
    directory.oninput = syncDirectory;
    syncDirectory();
    const search = input("checkbox", !!t?.search);
    const freq = select(frequency, t?.frequency || (view === "repeat" ? "daily" : "once"));
    const model = select({ "": "跟随设置", ...models }, t?.model || "");
    const interval = input("number", t?.interval || 2, 1, 365),
      every = field("间隔天数", interval);
    const time = input("time", t?.time),
      box = el("div", null, "preview");
    const timePreview = () => {
      box.hidden = !time.value;
      const w = currentWindow(Date.now(), data.settings);
      preview(box, shanghaiDay(instant(w.day, time.value) < w.start ? w.start + dayMs : w.start), time.value);
    };
    time.oninput = timePreview;
    timePreview();
    const minutes = input("number", t?.minutes, 1, 120);
    minutes.placeholder = "跟随设置";
    const keep = input("checkbox", !!t?.keep),
      context = field("下次执行时延续同一会话", keep);
    const days = el("div", null, "actions");
    const checks = weekdays.map((day, i) => {
      const c = input("checkbox", t?.days?.includes(i));
      days.append(field("周" + day, c));
      return c;
    });
    freq.onchange = () => {
      days.hidden = freq.value !== "weekly";
      every.hidden = freq.value !== "interval";
      interval.disabled = every.hidden;
      context.hidden = freq.value === "once";
    };
    freq.onchange();
    const prompts = el("div");
    function add(value = "") {
      const row = el("div", null, "turn"),
        area = el("textarea");
      area.required = true;
      area.rows = 4;
      area.maxLength = 16000;
      area.value = value;
      area.placeholder = "填写这一轮的提示词，支持 Markdown";
      const del = button("移除", () => {
        row.remove();
        renumber();
      });
      row.append(el("b"), del, area);
      prompts.append(row);
      renumber();
    }
    function renumber() {
      [...prompts.children].forEach((row, i) => {
        const label = "第 " + (i + 1) + " 轮";
        row.firstChild.textContent = label;
        row.lastChild.setAttribute("aria-label", label);
        row.querySelector("button").hidden = prompts.children.length === 1;
      });
      more.disabled = prompts.children.length >= 12;
    }
    const more = button("＋ 添加下一轮", () => {
      add();
      prompts.lastChild.lastChild.focus();
    });
    (t?.prompts || [""]).forEach(add);
    form.append(
      field("任务名称", name),
      field("中心机工作目录（可选）", directory),
      hint,
      field("允许联网搜索和读取公开网页（WebSearch、WebFetch）", search),
      group(field("执行频率", freq), field("模型", model), every),
      days,
      group(field("上海时间（留空跟随设置）", time), field("超时分钟（可选）", minutes)),
      box,
      context,
      el("p", "最多 12 轮，按顺序执行。{{date}} 会替换为执行当天的上海日期。无 Shell 或外部 MCP。联网查询可能发送关键词，请勿包含敏感信息。"),
      prompts,
      more,
    );
    const submit = el("button", edit ? "保存修改" : "添加任务", "primary");
    form.append(submit);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const task = {
        name: name.value,
        directory: directory.value.trim(),
        search: search.checked,
        frequency: freq.value,
        model: model.value,
        time: time.value,
        minutes: minutes.value ? +minutes.value : null,
        keep: keep.checked,
        interval: +interval.value,
        days: checks.flatMap((c, i) => (c.checked ? [i] : [])),
        prompts: [...prompts.querySelectorAll("textarea")].map((x) => x.value),
      };
      await refresh({ action: edit ? "edit" : "create", id: edit ? t.id : undefined, task });
      if (!dialog.open && visible()) switchTo(task.frequency === "once" ? "once" : "repeat");
      else dialog.scrollTop = 0;
    };
    content.append(form);
    name.focus();
  }
  async function report(row) {
    modal(row.name);
    const id = epoch,
      request = ++reportRequest;
    try {
      const result = await api("nightly/" + row.id);
      if (!dialog.open || id !== epoch || !visible() || request !== reportRequest) return;
      content.append(
        el("p", local(row.started) + " · " + states[row.state] + " · " + models[row.model]),
        el("p", path(data.center, row.task)),
      );
      result.prompts.forEach((prompt, i) => {
        content.append(el("h3", "第 " + (i + 1) + " 轮"), el("div", prompt, "prompt"));
        if (result.results[i] !== undefined) content.append(el("div", result.results[i], "answer"));
      });
    } catch (e) {
      if (id === epoch) notify(e.message);
    }
  }
  function render() {
    const { settings: s, tasks, runs, blocked } = data;
    const running = runs.find((r) => r.state === "running");
    $("schedule-info").textContent =
      (s.enabled ? "自动调度已开启" : "自动调度已关闭") +
      "　·　上海 " +
      s.start +
      " – " +
      s.end +
      (running ? "　·　执行中 " + running.name : blocked ? "　·　" + states[blocked] : "");
    $("new-task").disabled = false;
    $("new-task").hidden = view === "settings" || view === "runs";
    for (const b of $("tabs").children) {
      b.setAttribute("aria-pressed", String(view === b.dataset.view));
      if (view === b.dataset.view) $("crumb").textContent = "夜间任务 / " + b.textContent;
    }
    jobs.replaceChildren();
    if (view === "settings") return settings();
    if (view === "runs") {
      jobs.append(el("p", "上海时间 · 最近 200 条执行记录"));
      for (const row of runs) {
        const item = el("div", null, "job"),
          info = el("div");
        info.append(
          el("b", row.name),
          el("p", local(row.started) + " · " + models[row.model] + " · " + states[row.state]),
        );
        item.append(
          info,
          button("查看报告", () => report(row)),
        );
        if (row.state === "running")
          item.append(
            button("取消执行", () => {
              if (confirm("停止该任务？")) refresh({ action: "cancel", id: row.id });
            }),
          );
        jobs.append(item);
      }
      if (!runs.length) jobs.append(el("div", "暂无执行记录", "empty"));
      return;
    }
    const list = tasks.filter((t) => (t.frequency === "once") === (view === "once"));
    jobs.append(
      el(
        "p",
        view === "once"
          ? "一次性任务优先，完成后归档。未开始的任务顺延，失败的任务暂停。"
          : "到期任务按列表顺序串行执行。可拖动排序，失败后暂停。",
      ),
    );
    list.forEach((t, i) => {
      const item = el("div", null, "job"),
        info = el("div"),
        actions = el("div", null, "actions");
      const active = running?.task === t.id;
      const act = (action, other = {}) => refresh({ action, id: t.id, ...other });
      const label =
        t.frequency === "weekly"
          ? t.days.map((d) => "周" + weekdays[d]).join("、")
          : t.frequency === "interval"
            ? "每 " + t.interval + " 天"
            : frequency[t.frequency];
      info.append(
        el("b", t.name),
        el(
          "p",
          [
            active ? "执行中" : t.paused ? "已暂停" : "待执行",
            label,
            t.time || s.start,
            models[t.model || s.model],
            t.prompts.length + " 轮",
            t.keep ? "延续会话" : "",
            t.search ? "可联网" : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      if (t.directory) info.append(el("p", t.directory));
      item.append(info, actions);
      if (active) actions.append(button("查看进度", () => switchTo("runs")));
      else {
        if (list.length > 1) {
          for (const [text, d] of [
            ["↑", -1],
            ["↓", 1],
          ]) {
            const b = button(text, () => act("move", { to: list[i + d].id }));
            b.disabled = !list[i + d];
            b.setAttribute("aria-label", d === 1 ? "下移" : "上移");
            actions.append(b);
          }
          item.draggable = true;
          item.ondragstart = (e) => {
            drag = t.id;
            e.dataTransfer.setData("text/plain", t.id);
          };
          item.ondragend = () => (drag = undefined);
          item.ondragover = (e) => e.preventDefault();
          item.ondrop = (e) => {
            e.preventDefault();
            if (drag && drag !== t.id) refresh({ action: "move", id: drag, to: t.id });
            drag = undefined;
          };
        }
        actions.append(
          button("编辑", () => editor(t)),
          button("复制", () => editor(t, true)),
          button(t.paused ? "恢复" : "暂停", () => act("pause")),
          button("立即运行", () => {
            if (confirm("现在运行并消耗 Claude 额度？将计入本轮任务，不受自动调度开关和时间窗口限制。"))
              act("run");
          }),
          button("删除", () => {
            if (confirm("删除该任务？历史报告和目录将保留。")) act("delete");
          }),
        );
      }
      jobs.append(item);
    });
    if (!list.length)
      jobs.append(el("div", view === "once" ? "队列为空，暂无一次性任务" : "尚未创建周期任务", "empty"));
  }
  return { show, clear, leave, visible, refresh };
}
