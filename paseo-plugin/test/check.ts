import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderConnection,
} from "@getpaseo/plugin/server/provider";
import { provider } from "../index.server";
import { usageSource } from "../server/usage";
import { backends, connectionSchema, ids } from "../shared/settings";
import { doctor, launch, status, sync } from "../server/launch";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "paseo-remote-"));
  const command = join(dir, "test cli-remote");
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "status") {
  console.log(JSON.stringify({role:"worker",version:"1.2.0",host:"default",centerVersion:args[2] ? "1.3.0" : undefined}));
} else if (args[0] === "usage") {
  const [_, backend, json, flag, host, refresh] = args;
  if (json !== "--json" || flag !== "--host" || process.env.CLI_REMOTE_SSH !== "test ssh") process.exit(2);
  if (host === "offline") {
    console.error("cli-remote: private error");
    process.exit(1);
  }
  if (host === "no-plan") {
    console.log(JSON.stringify({[backend]:{status:"unavailable",reason:"no_quota"}}));
    process.exit(1);
  }
  const weekly = {id:"week",label:"Weekly",summary:true,usedPct:80,remainingPct:20,
    resetsAt:null,durationSeconds:604800};
  const five = {id:"short",label:"5h",summary:true,usedPct:0,remainingPct:100,
    resetsAt:"2099-01-01T00:00:00.000Z",durationSeconds:18000};
  console.log(JSON.stringify({[backend]:{
    status:"available", plan:"pro", observedAt:"2026-01-02T00:00:00.000Z",
    windows:refresh === "--refresh" ? [five, weekly] : [weekly],
    accountId:"private"
  }}));
} else if (args[0] === "update") {
  console.log(args.join(" "));
} else if (args.at(-1) === "doctor") {
  console.log(args.join(" "));
  if (args[0] === "codex") {
    console.error("unrelated startup warning");
    console.error("cli-remote: worker sandbox failed: Permission denied");
    process.exitCode = 1;
  }
} else {
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params} = JSON.parse(line);
    if (id === undefined) return;
    let result = {};
    if (method === "initialize") result = {protocolVersion:1,agentCapabilities:{}};
    if (method === "session/new") {
      fs.appendFileSync(process.env.TRACE,JSON.stringify({
        args, cwd:process.cwd(), requested:params.cwd, ssh:process.env.CLI_REMOTE_SSH
      })+"\\n");
      result = {sessionId:"local"};
    }
    console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
  });
}
`,
    { mode: 0o700 },
  );
  return { dir, command, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("validate settings, enable only selected backends, keep Claude on the daemon", () => {
  const settings = connectionSchema.parse({ command: process.execPath });
  for (const host of ["-option", "bad host", "a\nb"]) {
    assert.equal(connectionSchema.safeParse({ host }).success, false);
  }
  assert.equal(connectionSchema.safeParse({ command: "./project-script" }).success, false);
  assert.deepEqual(launch(settings, "cc").args, ["cc", "--daemon"]);
  assert.deepEqual(launch(settings, "codex").args, ["codex", "--daemon"]);
  const direct = launch({ ...settings, codexDaemon: false }, "codex", { CLI_REMOTE_DAEMON: "on" });
  assert.deepEqual(direct.args, ["codex"]);
  assert.equal(direct.env.CLI_REMOTE_DAEMON, "off");
  assert.throws(() => launch({ ...settings, cc: false }, "cc"), /Disabled/);
});

test("inspect versions, diagnose the sandbox and sync only the selected center", async (t) => {
  const { command, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, host: "override" });
  assert.deepEqual(await status(c, true), {
    role: "worker",
    host: "override",
    version: "1.2.0",
    centerVersion: "1.3.0",
  });
  assert.equal((await sync(c)).output, "update --host override");
  assert.equal((await sync({ ...c, host: "" })).output, "update --host default");
  assert.equal((await doctor(c, "cc")).output, "cc --host override --daemon doctor");
  const sandbox = await doctor(c, "codex");
  assert.equal(sandbox.ok, false);
  assert.match(sandbox.output, /^cli-remote: worker sandbox failed/);
});

async function open(connection: ProviderConnection, cwd: string, id: string) {
  const ready = new Promise<void>((resolve, reject) => {
    const off = connection.onEvent((event) => {
      if (!("requestId" in event) || event.requestId !== id) return;
      if (event.type === "session.ready") {
        off();
        resolve();
      }
      if (event.type === "request.failed") {
        off();
        reject(new Error(event.error.message));
      }
    });
  });
  await connection.send({
    type: "session.open",
    sessionId: id,
    requestId: id,
    history: "skip",
    config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
  await ready;
}

for (const backend of backends)
  test(backend + " uses Paseo's ACP command launcher per project", { timeout: 15_000 }, async (t) => {
    const { command, dir, cleanup } = fixture();
    t.after(cleanup);
    const trace = join(dir, "trace");
    const a = join(dir, "first project"),
      b = join(dir, "second project");
    mkdirSync(a);
    mkdirSync(b);
    const c = connectionSchema.parse({ command, host: "first", sshCommand: "ssh -p 2222" });
    const agent = provider(backend, async () => c);
    assert.equal(agent.id, ids[backend]);
    const base = { command: agent.command![0], args: agent.command!.slice(1), env: { TRACE: trace } };
    const connection = await agent.connect({
      launch: base,
      capabilities: PROVIDER_CAPABILITIES,
      versions: [PROVIDER_PROTOCOL_VERSION],
    });
    try {
      await open(connection, a, "a");
      c.host = "second";
      await open(connection, b, "b");
      c[backend] = false;
      assert.equal((await agent.status!({ launch: base })).available, false);
      await assert.rejects(open(connection, a, "disabled"), /Disabled/);
      await assert.rejects(open(connection, ".", "relative"), /project directory/);
      const calls = readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        calls,
        [a, b].map((cwd, i) => ({
          cwd,
          requested: cwd,
          ssh: "ssh -p 2222",
          args: [backend, "--host", i ? "second" : "first", "--daemon"],
        })),
      );
    } finally {
      await connection.close();
    }
  });

for (const backend of backends) {
  test(backend + " usage tracks the selected center and reported windows", async t => {
    const { command, cleanup } = fixture();
    t.after(cleanup);
    const c = connectionSchema.parse({ command, sshCommand: "test ssh" });
    const source = usageSource(backend, async () => c);
    const discover = () => source.discover({ kind: "global" });
    const [account] = await discover();
    assert.equal(account.provider, ids[backend]);
    assert.deepEqual(await source.discover({ kind: "session", provider: "other", env: {} }), []);
    const report = await source.fetch(account.input);
    assert.equal(report.status, "available");
    assert.equal(report.planLabel, "pro");
    assert.deepEqual(report.windows.map(w => w.label), ["Weekly"]);
    assert.equal(report.windows[0].remainingPct, 20);
    assert.equal(report.windows[0].tone, "warning");
    assert.ok(!JSON.stringify(report).includes("private"));
    const refreshed = await source.fetch(account.input);
    assert.equal(refreshed.status, "available");
    assert.deepEqual(refreshed.windows.map(w => w.label), ["5h", "Weekly"]);

    c.host = "no-plan";
    assert.equal((await source.fetch(account.input)).status, "error");
    const [next] = await discover();
    assert.notEqual(next.key, account.key);
    assert.equal((await source.fetch(next.input)).status, "unavailable");
    c.host = "offline";
    const error = await source.fetch((await discover())[0].input);
    assert.equal(error.status, "error");
    assert.ok(!JSON.stringify(error).includes("private"));
    c[backend] = false;
    assert.deepEqual(await discover(), []);
  });
}
