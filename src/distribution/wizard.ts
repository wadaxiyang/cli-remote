import { createInterface } from "node:readline";
import { backends, type Backend } from "../backends";
import { knownCenter, machine, validHost } from "../machine";
import { selfCmd } from "../platform";
import { checkCenter } from "../workers";

const names = { cc: "Claude Code", codex: "Codex", grok: "Grok Build", dsh: "DeepSeek Harness" };
type Choice = { args: string[]; id?: string; backend?: Backend };

export async function chooseSetup(
  ask: (question: string) => Promise<string>, show: (message: string) => void,
  inspect = (host: string) => checkCenter(host, ["inspect"]),
): Promise<Choice | undefined> {
  show("cli-remote  /  初始化\n  1  中心机    运行已登录的厂商 CLI\n  2  工作机    保存项目并执行工具");
  const role = await ask("选择本机角色 [1/2，回车取消] ");
  if (!role) return;
  if (role === "1") {
    show("将安装或复用 cli-remoted，并将本机设为中心机。");
    if (/^y(es)?$/i.test(await ask("确认继续？[y/N] "))) return { args: ["center"] };
    return;
  }
  if (role !== "2") throw new Error("请选择 1 或 2");
  const input = await ask("中心机 SSH 别名或 user@host [回车取消] ");
  if (!input) return;
  const host = validHost(input);
  show("正在通过 SSH 检查中心机和守护进程…");
  const remote = await inspect(host);
  if (!remote.centerId || !remote.daemon) throw new Error("请先在中心机运行 cli-remote init center 并检查 daemon status");
  show([remote.hostname ?? host, "v" + remote.version, remote.centerId, "cli-remoted ✓"].join("   "));
  const old = knownCenter(host);
  if (old && old !== remote.centerId) show("警告：该 SSH 地址的中心机身份已变化。重新绑定将隔离旧会话。");
  show("选择要生成配置的 Agent（版本检测不验证登录）");
  backends.forEach((b, i) => {
    const info = remote.versions?.[b];
    show("  " + (i + 1) + "  " + names[b] + "   " + (info?.missing ? "未安装" : info?.version ?? "版本未知"));
  });
  const selected = await ask("Agent [1–4，回车跳过配置] ");
  if (selected && !/^[1-4]$/.test(selected)) throw new Error("请选择 1 至 4");
  const backend = selected ? backends[Number(selected) - 1] : undefined;
  const lazy = !/^y(es)?$/i.test(await ask("立即同步 Codex 执行包？[y/N，默认首次使用时安装] "));
  if (!/^y(es)?$/i.test(await ask("确认绑定 " + host + " 并同步工作机？[y/N] "))) return;
  return { args: ["worker", "--host", host, ...(lazy ? ["--lazy"] : [])], backend, id: remote.centerId };
}

const print = (message: string) => { process.stderr.write(message + "\n"); };

export async function wizard() {
  const current = machine();
  if (current) console.error("当前角色", current.role, current.role === "worker" ? current.host : "");
  const ui = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const lines = ui[Symbol.asyncIterator]();
  let closed = false;
  ui.on("SIGINT", () => ui.close()).on("close", () => { closed = true; });
  let choice;
  try {
    choice = await chooseSetup(async question => {
      if (closed) return "";
      process.stderr.write(question);
      const line = await lines.next();
      return line.done || closed ? "" : line.value.trim();
    }, print);
  } finally { ui.close(); }
  if (!choice) return print("已取消，未更改绑定。");
  // An update may exec a different signed Lite. Pass the resolved arguments
  // to the normal entry point so it never reopens the wizard after exec.
  const child = Bun.spawn([...selfCmd(), "init", ...choice.args], {
    env: { ...process.env, CLI_REMOTE_INIT_CENTER: choice.id },
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (await child.exited !== 0) throw new Error("初始化失败，请检查上方提示");
  if (!choice.id) return print("运行 cli-remote cli list 检查版本，完成厂商登录后在工作机运行 cli-remote init。");
  const b = choice.backend;
  print("在工作机项目目录验证：cli-remote doctor" + (b ? " --backend " + b : ""));
  if (b) {
    print("可合并到 Zed settings.json 的 ACP 配置（未写入文件）");
    console.log(JSON.stringify({ agent_servers: {
      [names[b] + " (remote)"]: { type: "custom", command: "cli-remote", args: [b] },
    } }, null, 2));
  }
}
