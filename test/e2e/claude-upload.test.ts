import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { splitArgs } from "../../src/ssh";
import { loopback } from "./loopback";
import { until } from "./transport";

// Produce the real upload command with a disposable worker identity. Test
// both an ordinary EOF (also possible on transport loss) and a torn SSH link.
test("Claude only replaces a center transcript after receiving the complete worker snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-upload-")), center = join(dir, "center"), worker = join(dir, "worker");
  const id = crypto.randomUUID(), project = join(worker, "project with spaces");
  const old = '{"type":"old"}\n', complete = old + JSON.stringify({ text: "测试".repeat(16384) }) + "\n";
  const path = process.env.PATH!;
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    mkdirSync(center);
    mkdirSync(project, { recursive: true });
    const env = { HOME: worker, PATH: path, FAKE_HOST_HOME: center };
    const command = (text: string) => {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e",
        `import { uploadCommand } from ${JSON.stringify(join(import.meta.dir, "../../src/claude/ssh.ts"))};
         console.log(uploadCommand("${id}", process.cwd(), ${Buffer.byteLength(text)}))`], { cwd: project, env });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trimEnd();
    };
    if (process.env.CLI_REMOTE_TEST_SSH === "1") ssh = await loopback(dir, center, path);
    const transport = ssh ? [...splitArgs(ssh.ssh), "-T", "127.0.0.1"] : [join(import.meta.dir, "fakessh"), "-T", "fakehost"];
    const send = (cmd: string, data: string) => Bun.spawnSync([...transport, cmd], {
      cwd: project, env, stdin: Buffer.from(data), stdout: "ignore", stderr: "ignore",
    }).exitCode;
    const initial = command(old), replace = command(complete);
    const transcripts = () => [...new Bun.Glob(".claude/projects/*/" + id + ".jsonl").scanSync({ cwd: center, absolute: true })];
    expect(send(initial, old.slice(0, -1))).not.toBe(0);
    expect(transcripts()).toEqual([]);
    expect(send(initial, old)).toBe(0);
    const [file] = transcripts();
    expect(file).toBeDefined();
    const history = () => readFileSync(file!, "utf8");
    const entries = () => readdirSync(dirname(file!));
    const truncated = complete.slice(0, 16384);
    expect(send(replace, truncated)).not.toBe(0);
    expect(history()).toBe(old);
    expect(send(replace, complete + "excess")).not.toBe(0);
    expect(history()).toBe(old);
    expect(entries()).toEqual([id + ".jsonl"]);
    for (const fault of ssh ? ["link loss", "center update"] : ["center update"]) {
      const proc = Bun.spawn([...transport, replace], { env, cwd: project, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      try {
        proc.stdin.write(truncated);
        await proc.stdin.flush();
        await until("partial upload", () => entries().some(name => name !== id + ".jsonl" && statSync(join(dirname(file!), name)).size > 0));
        if (fault === "center update") {
          writeFileSync(file!, "concurrent\n");
          proc.stdin.write(complete.slice(truncated.length));
          await proc.stdin.end();
          expect(await proc.exited).not.toBe(0);
        }
      } finally {
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await proc.exited;
          proc.stdin.end();
        }
      }
      await until("remote upload cleanup", () => entries().length === 1);
      expect(history()).toBe(fault === "center update" ? "concurrent\n" : old);
    }
    const other = join(center, "unrelated");
    writeFileSync(other, "unchanged");
    symlinkSync(other, file + ".tmp");
    expect(send(replace, complete)).toBe(0);
    expect(history()).toBe(complete);
    expect(readFileSync(other, "utf8")).toBe("unchanged");
    expect(existsSync(file + ".tmp")).toBeTrue();
    expect(statSync(file!).mode & 0o777).toBe(0o600);
    expect(send(initial, old)).toBe(0);
    expect(history()).toBe(complete);
  } finally {
    try { await ssh?.stop(); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  }
}, 20000);
