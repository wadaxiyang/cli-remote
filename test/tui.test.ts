import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { homeItems, render } from "../src/tui";

const entry = [process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts")];
const worker = { role: "worker", host: "devbox", lazy: true } as const;

test("home shows local role actions and clips wide text without terminal escapes", () => {
  const items = homeItems(worker);
  expect(homeItems()[0].label).toBe("初始化与绑定");
  expect(homeItems({ role: "center" }).map(i => i.label)).toContain("厂商 CLI");
  expect(items.map(i => i.label)).not.toContain("厂商 CLI");
  const frame = render({ title: "管理首页", items, index: 8 }, "主机\x1b[2J" + "长".repeat(80), 31, 10, false);
  expect(frame).not.toContain("\x1b");
  expect(frame).toContain("› 9");
  expect(frame.split("\n").length).toBeLessThanOrEqual(10);
  for (const line of frame.split("\n")) expect(Bun.stringWidth(line)).toBeLessThan(31);
});

test("no arguments without an interactive terminal keeps the usage error", () => {
  const r = Bun.spawnSync(entry, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(r.exitCode).toBe(1);
  expect(r.stdout.length).toBe(0);
  expect(r.stderr.toString()).toContain("Usage: cli-remote");
  expect(r.stderr.toString()).not.toContain("\x1b[");
});

test("TTY navigation is offline until requested, confirms changes and gives the terminal back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-tui-"));
  const config = join(dir, ".config/cli-remote");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "machine.json"), JSON.stringify(worker));
  const calls = join(dir, "calls");
  for (const cmd of ["ssh", "paseo"]) writeFileSync(join(dir, cmd),
    '#!/bin/sh\necho "$0 $*" >> "$HOME/calls"\necho mock-command\n', { mode: 0o700 });

  const decoder = new TextDecoder();
  let out = "";
  const terminal = new Bun.Terminal({ cols: 80, rows: 24, data: (_, data) => { out += decoder.decode(data, { stream: true }); } });
  const proc = Bun.spawn(entry, { terminal, cwd: dir, env: { HOME: dir, PATH: dir, TERM: "xterm", NO_COLOR: "1" } });
  async function wait(text: string, keys?: string) {
    if (keys) terminal.write(keys);
    for (let i = 0; i < 200 && !out.includes(text); i++) await Bun.sleep(10);
    expect(out).toContain(text);
    out = "";
  }
  try {
    await wait("项目连接");
    expect(existsSync(calls)).toBeFalse();
    await wait("› 2", "\x1b[B");
    await wait("已找到 Paseo CLI", "4");
    await wait("[y/N]", "3");
    await wait("已取消", "\r");
    expect(existsSync(calls)).toBeFalse();
    await wait("回车返回", "1");
    expect(readFileSync(calls, "utf8")).toBe(join(dir, "paseo") + " plugin ls cli-remote\n");
    await wait("检查插件", "\r");
    await wait("项目连接", "\x1b[D");
    await wait("[y/N]", "8");
    await wait("已取消", "n");
    await wait("选择本机角色", "9");
    await wait("回车返回", "\r");
    await wait("项目连接", "\r");
    terminal.write("\x03");
    expect(await proc.exited).toBe(0);
    await wait("\x1b[?25h\x1b[?1049l");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    if (proc.exitCode === null) proc.kill();
    terminal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 12000);
