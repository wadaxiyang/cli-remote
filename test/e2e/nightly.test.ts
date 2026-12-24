import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stream } from "./claude-stream";
import { daemonControl } from "./daemon";
import { quote } from "../../src/wire";
import { workspace } from "../../history-web/workspace.mjs";
import { waitDaemon } from "../../src/daemon";

test("nightly uses the daemon, real Claude CLI and isolated native history with a loopback model", async () => {
  const home = mkdtempSync(join(tmpdir(), "nightly-"));
  const center = randomUUID(),
    task = randomUUID(),
    second = randomUUID();
  const prompts: string[] = [],
    tools = new Set<string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/messages")) return Response.json({});
      const body: any = await req.json();
      if (!body.stream)
        return Response.json({
          id: "fixture",
          role: "assistant",
          type: "message",
          model: body.model,
          content: [{ type: "text", text: "title" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      prompts.push(JSON.stringify(body.messages));
      for (const tool of body.tools || []) tools.add(tool.name);
      const last = prompts.at(-1)!;
      if (!last.includes("tool_result")) {
        if (last.includes("first-marker"))
          return stream(body.model, {
            name: "Write",
            input: { file_path: "summary.md", content: "own workspace" },
          });
        if (last.includes("outside-marker"))
          return stream(body.model, {
            name: "Write",
            input: { file_path: join(home, "outside.md"), content: "not allowed" },
          });
      }
      return stream(body.model, undefined, "nightly reply");
    },
  });
  const daemon = join(home, ".cli-remote"),
    path = process.env.PATH!;
  const cli =
    process.env.CLI_REMOTE_TEST_CLAUDE_BIN ||
    require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  const start = (extra: object) => {
    const socket = connect(join(daemon, "daemon.sock"));
    socket.write(
      JSON.stringify({
        nightly: {
          center,
          task,
          resume: null,
          prompts: ["first-marker", "second-marker"],
          model: "sonnet",
          minutes: 1,
          fiveHour: 50,
          weekly: 10,
          pauseBusy: true,
          deadline: null,
          ...extra,
        },
      }) + "\n",
    );
    const result = (async () => {
      let text = "";
      for await (const chunk of socket) text += chunk;
      return text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    })();
    return { socket, result };
  };
  try {
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    mkdirSync(join(home, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(home, ".config/cli-remote/node-id"), center);
    writeFileSync(
      join(home, ".local/bin/claude"),
      `#!/bin/sh
if [ "$1" != -p ]; then exec ${quote(process.execPath)} --no-env-file ${quote(join(import.meta.dir, "usage-vendor.ts"))} "$@"; fi
test -z "$SSH_AUTH_SOCK" || exit 4
printf '%s %s\\n' "$PPID" "$PWD" >> "$HOME/started"
if [ -e "$HOME/wait" ]; then echo $$ > "$HOME/pid"; exec sleep 45; fi
exec env -i PATH="$PATH" HOME="$HOME" CLAUDE_CONFIG_DIR="$HOME/.claude" CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \\
  CLAUDE_CODE_PROJECT_DIR_NAME="$CLAUDE_CODE_PROJECT_DIR_NAME" ANTHROPIC_API_KEY=test ANTHROPIC_BASE_URL=${quote(server.url.origin)} \\
  ${quote(cli)} "$@"
`,
      { mode: 0o700 },
    );
    expect(daemonControl(home, path, "install").success).toBe(true);
    // Installing the signed test release requests an asynchronous idle reload.
    await waitDaemon(daemon);
    expect(await start({ center: randomUUID() }).result).toEqual([{ blocked: "invalid" }]);
    expect(await start({ weekly: 30 }).result).toEqual([{ blocked: "quota" }]);
    expect(await start({ model: "opus" }).result).toEqual([{ blocked: "quota" }]);
    expect(await start({ task: "../outside" }).result).toEqual([{ blocked: "invalid" }]);
    expect(existsSync(join(home, "started"))).toBe(false);
    const events = await start({}).result;
    expect(events.slice(0, 3)).toEqual([{ started: true }, { result: "nightly reply" }, { result: "nightly reply" }]);
    const { session } = events[3];
    expect(session).toBeString();
    expect(prompts.at(-1)).toContain("first-marker");
    expect(prompts.at(-1)).toContain("second-marker");
    expect(tools.has("Bash")).toBe(false);
    expect(tools.has("Read")).toBe(true);
    expect(await start({ task: second, resume: session }).result).toEqual([{ failed: "runtime" }]);
    expect((await start({ task: second, prompts: ["different-marker"] }).result)[1]).toEqual({ result: "nightly reply" });
    expect(prompts.at(-1)).not.toContain("first-marker");
    const pid = readFileSync(join(daemon, "daemon.pid"), "utf8").trim();
    const root = join(daemon, "nightly", center);
    expect(readFileSync(join(home, "started"), "utf8").trim().split("\n")).toEqual(
      [task, task, second].map((id) => pid + " " + join(root, id)),
    );
    expect(readFileSync(join(root, task, "summary.md"), "utf8")).toBe("own workspace");
    expect(existsSync(join(root, second, "summary.md"))).toBe(false);
    expect(tools.has("WebSearch")).toBe(false);
    expect(tools.has("WebFetch")).toBe(false);
    const directory = join(home, "daily news");
    mkdirSync(directory);
    const custom = { directory, directoryId: workspace(home, directory)!.id, search: true, prompts: ["first-marker"] };
    expect(await start({ directory }).result).toEqual([{ blocked: "invalid" }]);
    expect(await start({ ...custom, resume: session }).result).toEqual([{ failed: "runtime" }]);
    expect((await start(custom).result).at(-1)).toHaveProperty("session");
    expect(readFileSync(join(directory, "summary.md"), "utf8")).toBe("own workspace");
    expect(tools.has("WebSearch")).toBe(true);
    expect(tools.has("WebFetch")).toBe(true);
    expect(tools.has("Bash")).toBe(false);
    renameSync(directory, directory + "-old");
    mkdirSync(directory);
    expect(await start(custom).result).toEqual([{ failed: "runtime" }]);
    expect(existsSync(join(directory, "summary.md"))).toBe(false);
    const denied = await start({ task: second, prompts: ["outside-marker", "must-not-run"] }).result;
    expect(existsSync(join(home, "outside.md"))).toBe(false);
    expect(denied.at(-1)).toEqual({ failed: "claude" });
    expect(prompts.join(" ")).not.toContain("must-not-run");
    const link = randomUUID();
    symlinkSync(join(root, task), join(root, link));
    expect(await start({ task: link }).result).toEqual([{ failed: "runtime" }]);
    writeFileSync(join(home, "wait"), "");
    const pending = start({});
    for (let i = 0; i < 150 && !existsSync(join(home, "pid")); i++) await Bun.sleep(20);
    const child = Number(readFileSync(join(home, "pid"), "utf8"));
    expect(await start({}).result).toEqual([{ blocked: "busy" }]);
    pending.socket.end();
    expect((await pending.result).at(-1)).toEqual({ failed: "cancelled" });
    expect(() => process.kill(child, 0)).toThrow();
  } finally {
    daemonControl(home, path, "stop");
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
