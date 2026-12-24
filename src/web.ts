import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { minPasswordLength, openAuth } from "../history-web/auth.mjs";
import { machine } from "./machine";
import { home, nodeId } from "./platform";

const usage = "Usage: cli-remote web passwd  (set or reset the Web account on the center)";

export async function webCommand(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) return console.log(usage);
  if (args.length !== 1 || args[0] !== "passwd") throw Error(usage);
  if (machine()?.role !== "center") throw Error("请在已初始化的中心机上运行 cli-remote web passwd");
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw Error("请在交互终端中设置 Web 账号");

  console.error("设置中心机 Web 账号。保存后原有登录全部失效。按 Ctrl+C 取消。");
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stderr.write(chunk);
      done();
    },
  });
  const ui = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  ui.once("line", () => { hidden = true; });
  const lines = ui[Symbol.asyncIterator]();
  ui.on("SIGINT", () => ui.close());
  async function ask(prompt: string, secret = false) {
    hidden = secret;
    process.stderr.write(prompt);
    const line = await lines.next();
    if (secret) process.stderr.write("\n");
    if (line.done) throw Error("已取消，未更改 Web 账号。");
    return line.value;
  }
  let username, password;
  try {
    username = await ask("Web 用户名 ");
    password = await ask(`新密码（至少 ${minPasswordLength} 个字符，输入不显示） `, true);
    if (password !== await ask("再次输入新密码 ", true)) throw Error("两次输入的密码不一致，未更改 Web 账号。");
  } finally { ui.close(); }

  const auth = openAuth({ dir: join(home, ".cli-remote/history-web"), center: nodeId() });
  try { await auth.setAccount(username, password); }
  finally { auth.close(); }
  console.error("Web 账号已保存。请在浏览器中登录，默认地址为 http://127.0.0.1:8787/");
}
