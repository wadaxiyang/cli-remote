import { emitKeypressEvents, type Key } from "node:readline";
import { hostname } from "node:os";
import pkg from "../package.json";
import { backends, backendNames } from "./backends";
import { machine, type Machine } from "./machine";
import { selfCmd } from "./platform";

type Item = { label: string; hint: string } & (
  | { args: string[]; paseo?: boolean; confirm?: string }
  | { items: Item[] }
);

const init = { label: "初始化与绑定", hint: "设置角色或更换中心机", args: ["init"] };
const status = { label: "连接状态", hint: "查看本机与中心机信息", args: ["status"] };
const doctor = { label: "后端诊断", hint: "按 Agent 检查环境与账号", items: [
  { label: "全部检查", hint: "诊断所有后端", args: ["doctor"] },
  ...backends.map(b => ({ label: backendNames[b], hint: "仅检查此后端", args: ["doctor", "--backend", b] })),
] };
const paseo = { label: "Paseo 插件", hint: "检查、安装或更新插件", items: [
  { label: "检查插件", hint: "查看 cli-remote 插件状态", paseo: true, args: ["plugin", "ls", "cli-remote"] },
  { label: "启用插件功能", hint: "允许使用第三方插件", paseo: true, args: ["daemon", "config", "set", "pluginsEnabled", "true"],
    confirm: "允许此工作机的 Paseo 加载第三方插件？" },
  { label: "安装插件", hint: "从 GitHub 安装 cli-remote", paseo: true, args: ["plugin", "install", "github:wadaxiyang/cli-remote:paseo-plugin"],
    confirm: "从 GitHub 安装插件？插件将以当前用户权限运行。" },
  { label: "更新插件", hint: "更新从 GitHub 安装的插件", paseo: true, args: ["plugin", "update", "cli-remote"],
    confirm: "更新此工作机的 cli-remote 插件？" },
] };
const agents = { label: "厂商 CLI", hint: "版本与托管安装", items: [
  { label: "已安装版本", hint: "查看版本与来源", args: ["cli", "list"] },
  { label: "检查更新", hint: "刷新签名推荐", args: ["cli", "check"] },
  { label: "安装 CLI", hint: "选择要托管的后端", items: backends.map(b =>
    ({ label: backendNames[b], hint: "安装到用户目录", args: ["cli", "install", b] })) },
  { label: "更新 CLI", hint: "逐项确认已安装的后端", args: ["cli", "update", "--all"] },
] };

export function homeItems(current?: Machine): Item[] {
  if (!current) return [init, { ...status, label: "本机状态", hint: "查看本机信息" },
    { label: "命令帮助", hint: "查看所有命令", args: ["--help"] }];
  const worker = current.role === "worker";
  return [
    worker ? status : { ...status, label: "中心机概况", hint: "查看版本、服务和连接汇总" },
    ...(worker ? [
      { label: "项目连接", hint: "任务、审批与断线重连", args: ["connections"] },
      doctor, paseo,
      { label: "项目会话", hint: "查看当前目录的历史", args: ["sessions"] },
    ] : [
      { label: "守护进程", hint: "查看实例和重载状态", args: ["daemon", "status"] },
      { label: "工作机列表", hint: "查看注册与最近连接", args: ["workers"] },
      agents, doctor,
    ]),
    { label: "订阅额度", hint: "查看账号用量", args: ["usage"] },
    { label: "最近日志", hint: "查看最近 20 条记录", args: ["logs", "--lines", "20"] },
    { label: worker ? "同步工作机" : "更新中心机", hint: worker ? "跟随中心机选定的版本" : "获取新版并在空闲时重载",
      args: ["update"], confirm: worker ? "从中心机同步当前工作机？" : "更新中心机并切换工作机使用的版本？" },
    init,
  ];
}

function fit(text: string, width: number) {
  text = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  if (Bun.stringWidth(text) <= width) return text;
  let out = "";
  for (const ch of text) {
    width -= Bun.stringWidth(ch);
    if (width < 1) break;
    out += ch;
  }
  return out + "…";
}

type Page = { title: string; items: Item[]; index: number };
export function render(page: Page, summary: string, cols: number, rows: number, color: boolean) {
  const width = Math.max(1, Math.min(cols - 1, 74));
  const style = (code: string, s: string) => color ? "\x1b[" + code + "m" + s + "\x1b[0m" : s;
  const room = Math.max(1, rows - 7);
  const first = Math.max(0, page.index - room + 1);
  const lines = [
    style("1;36", fit("  cli-remote  v" + pkg.version + "  /  " + page.title, width)),
    fit("  " + summary, width), style("2", "─".repeat(width)),
  ];
  page.items.slice(first, first + room).forEach(({ label, hint }, i) => {
    const pos = first + i, active = pos === page.index;
    const title = (active ? "  › " : "    ") + (pos + 1) + "  " + label;
    const row = width >= 48 ? title + " ".repeat(Math.max(2, 24 - Bun.stringWidth(title))) + hint : title;
    lines.push(active ? style("1;36", fit(row, width)) : fit(row, width));
  });
  lines.push(style("2", "─".repeat(width)));
  if (width < 48) lines.push(fit("  " + page.items[page.index].hint, width));
  lines.push(style("2", fit(width < 40 ? "  ↑↓  回车  Esc  q" : "  ↑↓ 移动   回车选择   数字直达   Esc 返回   q 退出", width)));
  return lines.join("\n");
}

const input = process.stdin, output = process.stderr;
const write = (s: string) => { output.write(s); };

// Own raw mode only while reading a menu. Children need the original TTY
// for prompts, progress and Ctrl+C. Their output stays in the scrollback.
async function readKeys(handle: (key: Key) => string | undefined, redraw?: () => void) {
  const raw = input.isRaw;
  let finish: (value: string) => void;
  const result = new Promise<string>(resolve => { finish = resolve; });
  let done = false;
  const quit = () => { done = true; finish("quit"); };
  const onKey = (_: string, key: Key) => {
    if (!key || done) return;
    if (key.name === "q" || (key.ctrl && ["c", "d"].includes(key.name ?? ""))) return quit();
    const action = handle(key);
    if (action) { done = true; finish(action); }
  };
  try {
    input.setRawMode(true);
    input.on("keypress", onKey).once("end", quit).resume();
    process.once("SIGTERM", quit).once("SIGINT", quit).once("SIGHUP", quit);
    if (redraw) {
      output.on("resize", redraw);
      write("\x1b[?1049h\x1b[?25l");
      redraw();
    }
    return await result;
  } finally {
    if (redraw) {
      output.off("resize", redraw);
      write("\x1b[?25h\x1b[?1049l");
    }
    process.off("SIGTERM", quit).off("SIGINT", quit).off("SIGHUP", quit);
    input.off("keypress", onKey).off("end", quit).pause();
    input.setRawMode(raw);
  }
}

async function execute(item: Extract<Item, { args: string[] }>) {
  const cmd = item.paseo ? ["paseo"] : selfCmd();
  write("\n  $ " + (item.paseo ? "paseo" : "cli-remote") + " " + item.args.join(" ") + "\n\n");
  if (item.paseo && !Bun.which("paseo")) {
    write("  未找到 paseo。请在运行 Paseo Daemon 的工作机检查 PATH。\n");
  } else {
    if (item.confirm) {
      write("  " + item.confirm + " [y/N] ");
      const answer = await readKeys(key => key.name === "y" && !key.ctrl && !key.meta ? "yes" : "back");
      write(answer === "yes" ? "y\n" : "已取消\n");
      if (answer !== "yes") return answer;
    }
    try {
      const child = Bun.spawn([...cmd, ...item.args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      const code = await child.exited;
      if (code) write("\n  执行失败，退出码 " + code + "\n");
    } catch (e) { write("  " + (e as Error).message + "\n"); }
  }
  write("\n  回车返回   q 退出\n");
  return readKeys(key => ["return", "enter", "escape"].includes(key.name ?? "") ? "back" : undefined);
}

export async function homeScreen() {
  emitKeypressEvents(input);
  const stack: Page[] = [];
  while (true) {
    const m = machine();
    const role = m?.role === "worker" ? "工作机" : m ? "中心机" : "未初始化";
    const summary = role + "  " + hostname() + (m?.role === "worker" ? "  →  " + m.host : "");
    if (!stack.length) stack.push({ title: "管理首页", items: homeItems(m), index: 0 });
    const redraw = () => {
      const page = stack.at(-1)!;
      const caption = page.items === paseo.items
        ? (Bun.which("paseo") ? "已找到 Paseo CLI" : "未找到 paseo，请检查工作机 PATH") : summary;
      write("\x1b[H\x1b[2J" + render(page, caption, output.columns || 80, output.rows || 24, !("NO_COLOR" in process.env)));
    };
    const action = await readKeys(({ name = "" }) => {
      const page = stack.at(-1)!;
      const count = page.items.length;
      const number = /^[1-9]$/.test(name) && +name <= count;
      if (name === "escape" || name === "left") {
        if (stack.length === 1) return "quit";
        stack.pop();
      } else if (name === "up" || name === "k") page.index = (page.index + count - 1) % count;
      else if (name === "down" || name === "j") page.index = (page.index + 1) % count;
      else if (number || name === "return" || name === "enter" || name === "right") {
        if (number) page.index = +name - 1;
        const item = page.items[page.index];
        if ("items" in item) stack.push({ title: item.label, items: item.items, index: 0 });
        else if (name !== "right") return "open";
      } else return;
      redraw();
    }, redraw);
    if (action === "quit") return;
    const page = stack.at(-1)!;
    const item = page.items[page.index];
    if ("args" in item && await execute(item) === "quit") return;
    if (item === init) stack.length = 0;
  }
}
