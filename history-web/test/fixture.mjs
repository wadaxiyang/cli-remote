import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { openIndex, importWorker, digest } from "../index.mjs";
export function put(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}
export function fixture(count = 1) {
  const home = mkdtempSync(join(tmpdir(), "history-test-"));
  const root = join(home, ".cli-remote");
  const config = join(home, ".config/cli-remote");
  const center = randomUUID(),
    worker = randomUUID(),
    runtime = digest([center]);
  const temp = join(root, "claude-linux");
  put(join(config, "node-id"), center);
  put(join(config, "machine.json"), { role: "center" });
  mkdirSync(join(temp, ".claude"), { recursive: true, mode: 0o700 });
  const stat = lstatSync(join(temp, ".claude"));
  const directory = digest(["linux", temp, stat.dev, stat.ino, stat.birthtimeMs, undefined]);
  put(join(config, "claude-runtime.json"), {
    provider: "linux",
    home: temp,
    identity: { id: runtime, directory },
  });
  put(join(temp, ".runtime-id"), runtime);
  put(join(root, "workers", worker + ".json"), { id: worker, hostname: "ib1" });
  const ctx = openIndex(home),
    paths = [];
  const lines = ["worker\t" + worker];
  const titles = [
    "优化远程会话的断线恢复",
    "检查构建任务的执行状态",
    "整理接口变更记录",
    "评审工作区访问权限",
    "修复列表分页问题",
    "更新发布说明",
  ];
  for (let i = 0; i < count; i++) {
    const cwd = "/data/work/" + ["cli-remote", "docs-site", "gateway"][i % 3],
      id = randomUUID();
    const scope = digest(["center", center, worker, cwd]);
    const dir = digest(["cc", scope, runtime]);
    put(join(root, "cc-owners", id), dir);
    const path = join(temp, ".claude/projects", dir, id + ".jsonl");
    put(
      path,
      [
        { type: "user", message: { content: "hello <img src=x onerror=alert(1)>" } },
        {
          type: "assistant",
          message: {
            content: [
              { type: "thinking", text: "secret" },
              { type: "text", text: "Only visible text." },
            ],
          },
        },
      ]
        .map((x) => JSON.stringify(x))
        .join("\n"),
    );
    paths.push(path);
    lines.push(
      ["project", "cc", scope, Buffer.from(cwd).toString("base64")].join("\t"),
      ["session", "cc", scope, runtime, id, Math.floor(Date.now() / 1000)].join("\t"),
      "paseo\t" +
        JSON.stringify({
          id,
          cwd,
          backend: "cc",
          title: titles[i % 6],
          model: "Sonnet",
          workspaceId: "w" + (i % 6),
          workspace: i % 2 ? "main" : "feature/history",
          projectId: "p" + (i % 3),
          project: cwd.split("/").pop(),
        }),
    );
  }
  lines.push("done");
  const report = lines.join("\n");
  importWorker(ctx, report);
  return {
    ctx,
    home,
    center,
    worker,
    report,
    paths,
    root,
    close() {
      ctx.db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
