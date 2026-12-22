import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("web passwd requires a center terminal and writes only after a matching hidden confirmation", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-web-"));
  const dir = join(home, ".config/cli-remote"), db = join(home, ".cli-remote/history-web/auth.sqlite");
  const entry = process.env.CLI_REMOTE_TEST_BIN ? [process.env.CLI_REMOTE_TEST_BIN] :
    [process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts")];
  const cmd = [...entry, "web", "passwd"];
  const env = { HOME: home, PATH: "/usr/bin:/bin", TERM: "xterm" };
  const password = "fixture password for terminal";
  async function interact(confirm: string) {
    let out = "";
    const decoder = new TextDecoder();
    const terminal = new Bun.Terminal({ data: (_, chunk) => { out += decoder.decode(chunk, { stream: true }); } });
    const proc = Bun.spawn(cmd, { env, terminal });
    async function send(prompt: string, input: string) {
      for (let i = 0; i < 300 && !out.includes(prompt); i++) await Bun.sleep(10);
      expect(out).toContain(prompt);
      terminal.write(input);
    }
    try {
      await send("用户名 ", "测试账号\r");
      await send("不显示） ", password + "\r");
      await send("再次输入新密码 ", confirm);
      const code = await proc.exited;
      expect(out).not.toContain(password);
      return code;
    } finally {
      if (proc.exitCode === null) proc.kill();
      terminal.close();
    }
  }
  try {
    mkdirSync(dir, { recursive: true });
    const machine = join(dir, "machine.json");
    writeFileSync(machine, '{"role":"worker","host":"example","lazy":true}');
    expect(Bun.spawnSync(cmd, { env }).stderr.toString()).toContain("中心机");
    writeFileSync(machine, '{"role":"center"}');
    expect(Bun.spawnSync(cmd, { env, stdin: "ignore" }).stderr.toString()).toContain("交互终端");
    expect(Bun.spawnSync([...cmd, password], { env }).stderr.toString()).not.toContain(password);
    expect(await interact("mismatch\r")).toBe(1);
    expect(existsSync(db)).toBeFalse();
    expect(await interact(password + "\r")).toBe(0);
    const saved = readFileSync(db);
    expect(saved.includes(password)).toBeFalse();
    expect(await interact("\x03")).toBe(1);
    expect(readFileSync(db)).toEqual(saved);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 15000);
