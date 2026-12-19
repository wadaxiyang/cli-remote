import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyEnabled, paseoView, registerHistory } from "../src/history-registration";
import { workspaceId } from "../src/platform";

test("registration requires private opt-in, a matching spawn and strictly limited metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-writer-"));
  try {
    const id = randomUUID(), center = randomUUID(), worker = randomUUID(), cwd = "/same/project";
    const entry = { id, cwd }, dest = join(dir, "history-web/auto");
    const target = { backend: "grok" as const, cwd: join(dir, "grok", workspaceId("", worker, cwd, center)) };
    expect(registerHistory(dir, center, worker, target, entry)).toBeUndefined();
    expect(historyEnabled(dir)).toBeFalse();
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    chmodSync(dest, 0o755);
    expect(historyEnabled(dir)).toBeFalse();
    chmodSync(dest, 0o700);
    expect(historyEnabled(dir)).toBeTrue();
    for (const data of [{ ...entry, id: "../invalid" }, { ...entry, cwd: "/other" }, { ...entry, token: "secret" },
      { ...entry, view: { projectId: "p", workspaceId: "w", title: "secret" } }]) {
      expect(registerHistory(dir, center, worker, target, data)).toBeUndefined();
    }
    expect(registerHistory(dir, center, randomUUID(), target, entry)).toBeUndefined();
    expect(registerHistory(dir, randomUUID(), worker, target, entry)).toBeUndefined();
    const cc = { backend: "cc" as const, cwd, claude: { worker, project: cwd, runtime: "f".repeat(64) }, writer: id };
    expect(registerHistory(dir, center, worker, cc, { ...entry, id: randomUUID() })).toBeUndefined();
    expect(registerHistory(dir, center, randomUUID(), cc, entry)).toBeUndefined();
    expect(readdirSync(dest)).toHaveLength(0);
    expect(registerHistory(dir, center, worker, target, entry)).toBeTrue();
    expect(registerHistory(dir, center, worker, cc, entry)).toBeTrue();
    expect(readdirSync(dest)).toHaveLength(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Paseo view requires the exact launcher workspace and project without symlinks or guesses", () => {
  const dir = mkdtempSync(join(tmpdir(), "history-view-"));
  try {
    const root = join(dir, ".paseo/projects");
    mkdirSync(root, { recursive: true });
    const project = { projectId: "repo", displayName: "Project" };
    const space = { workspaceId: "w", projectId: "repo", cwd: "/work", branch: "dev" };
    const spaces = join(root, "workspaces.json");
    writeFileSync(join(root, "projects.json"), JSON.stringify([project]));
    writeFileSync(spaces, JSON.stringify([space, { ...space, workspaceId: "other" }]));
    expect(paseoView("/work", "w", dir)).toEqual({
      projectId: "repo", project: "Project", workspaceId: "w", workspace: "dev",
    });
    expect(paseoView("/work", undefined, dir)).toBeUndefined();
    expect(paseoView("/other", "w", dir)).toBeUndefined();
    writeFileSync(spaces, JSON.stringify([space, space]));
    expect(paseoView("/work", "w", dir)).toBeUndefined();
    rmSync(spaces);
    writeFileSync(join(dir, "target"), JSON.stringify([space]));
    symlinkSync(join(dir, "target"), spaces);
    expect(paseoView("/work", "w", dir)).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a dropped history acknowledgement retries metadata only, never a confirmed input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "history-replay-"));
  try {
    const config = join(dir, ".config/cli-remote");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "machine.json"), JSON.stringify({ role: "worker", host: "test", lazy: true }));
    const session = randomUUID();
    const peer = `
      const send = msg => console.log(JSON.stringify(msg));
      const lines = console[Symbol.asyncIterator]();
      const next = async () => JSON.parse((await lines.next()).value);
      const hello = await next();
      const check = ok => { if (!ok) { send({ type:"error", code:"refused", message:"unexpected history replay" }); process.exit(1); } };
      check(!!hello.worker && !!hello.spawn === (hello.out === 0));
      send({type:"ok", protocol:hello.protocol, in:hello.out === 0 ? 0 : 1, history:true});
      send({type:"replayed", out:hello.out, bytes:0, lingerMs:1000});
      if (hello.out === 0) {
        const input = await next();
        check(input.type === "in" && input.seq === 1 && input.line === "one");
        send({ type:"ack_in", seq:1 });
        send({ type:"out", seq:1, line:"open" });
      }
      if (hello.out <= 1) {
        const event = await next();
        check(event.type === "history" && event.entry.id === "${session}" && !("seq" in event));
        if (hello.out === 1) {
          send({type:"history_ack",id:event.entry.id});
          send({type:"out",seq:2,line:"confirmed"});
        }
      } else {
        check(hello.out === 2);
        check(!await Promise.race([next(), Bun.sleep(100)]));
        send({ type:"exit", code:0, signal:null, out:2 });
      }
      process.exit(0);
    `;
    const worker = `
      import { channel } from ${JSON.stringify(join(import.meta.dir, "../src/channel.ts"))};
      const remote = channel({ssh:[process.execPath,"--no-env-file","-e",${JSON.stringify(peer)}],
        workerHost:"test", spawn:{argv:["fixture"],cwd:".",env:{}}, remoteCommand:"attach"});
      remote.stdout.on("data", data => {
        if (data.toString().trim() === "open") remote.registerSession("${session}");
        process.stdout.write(data);
      });
      remote.once("exit", code => process.exit(code ?? 1));
      remote.stdin.write("one\\n");
    `;
    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", worker], {
      cwd: dir, env: { HOME: dir, CLI_REMOTE_CENTER_ID: randomUUID() }, timeout: 7000,
      stdout: "pipe", stderr: "pipe",
    });
    expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("open\nconfirmed\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 10000);
