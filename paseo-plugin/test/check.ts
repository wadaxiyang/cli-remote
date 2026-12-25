import "./recovery";
import "./claude-login";
import "./assignments";
import "./team";
import "./health";
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { join } from "node:path";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  type ProviderConnection, type ProviderEvent, type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { provider } from "../index.server";
import { healthMonitor, probe } from "../server/health";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { dashboard, maintenance } from "../server/dashboard";
import { selections } from "../server/selections";
import { retryNotice, retryText } from "../shared/retry";
import { health, remoteDraft } from "../shared/overview";
import { workerLinks, linkSchema, work, links, transferPercent, type Report } from "../shared/dashboard";
import { canOfferFullAccess, confirmFullAccess } from "../shared/permissions";
import { quotaAlerts, usageSource } from "../server/usage";
import { backends, meteredBackends, connectionSchema, ids } from "../shared/settings";
import { doctor, launch, status, sync } from "../server/launch";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "paseo-remote-"));
  const command = join(dir, "test cli-remote");
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
// The official v0.1.10 launcher parses flags before running the newer build.
if (args[0] !== "codex" && args.includes("--mode")) process.exit(2);
if (args[0] === "status") {
  fs.appendFileSync(__filename+".reads",args.join(" ")+"\\n");
  if (args[3] === "offline") process.exit(1);
  console.log(JSON.stringify({role:"worker",version:"1.2.0",host:"default",centerVersion:args[2] ? "1.3.0" : undefined,features:fs.existsSync(__filename+".legacy") ? undefined : ["backend-doctor","connections","codex-mode",...(process.env.CENTER_MODELS ? ["grok-catalog","cc-catalog"] : [])]}));
} else if (args[0] === "sessions") {
  const backend=args[args.indexOf("--backend")+1];
  const cwd=require("node:path").dirname(__filename);
  if (!args.includes("--all") && cwd!==process.cwd()) process.exit(1);
  console.log(JSON.stringify({sessions:[{backend,sessionId:"session-1",title:"Project notes",cwd,updatedAt:"2026-01-01T00:00:00.000Z"}]}));
} else if (args[0] === "connections") {
  const watch = args.includes("--watch");
  if (args.join(" ") !== (watch ? "connections --json --watch --host default" : "connections --host default --json") || process.cwd() !== require("node:path").dirname(__filename)) process.exit(1);
  const base = {id:"one", agentId:"agent1", workspaceId:"p", workerId:"worker", host:"default", backend:"cc",
    version:"1", transport:"daemon", state:"connected", started:1, changed:1, attempts:0};
  if (fs.existsSync(__filename+".review")) Object.assign(base,{backend:"codex",autoReview:{count:1,since:1000,timeoutMs:600000,action:"private"}});
  if (fs.existsSync(__filename+".retry")) Object.assign(base,{state:"reconnecting",reason:"ssh",attempts:2,nextAttemptAt:5000});
  console.log(JSON.stringify({ connections:[base, {...base,id:"two",agentId:"agent2"}, {...base,host:"other"},
    {...base,workspaceId:"q"}, {...base,agentId:undefined}]}));
  if (watch) setInterval(()=>{}, 1000);
} else if (args[0] === "doctor") {
  const backend = args[args.indexOf("--backend")+1];
  fs.appendFileSync(__filename+".trace",JSON.stringify({args,cwd:process.cwd()})+"\\n");
  console.error("cli-remote: private diagnostic");
  console.log(JSON.stringify({ok:false,version:"1.3.0",upstreams:[],checks:[{name:backend,result:"fail",detail:"sandbox"}]}));
  process.exitCode = 1;
} else if (args[0] === "cleanup") {
  const apply = args.includes("--apply");
  if (apply) fs.writeFileSync(__filename+".applied","yes");
  const items=fs.existsSync(__filename+".changed") ? ["new cache"] : ["old cache"];
  console.log(JSON.stringify({apply,items,busy:false}));
} else if (args[0] === "models" && args[1] === "cc") {
  const global = args.includes("--global");
  if (!global && process.cwd() !== require("node:path").dirname(__filename)) process.exit(2);
  if (args.includes("--cache-key")) {
    console.log((fs.existsSync(__filename+".edited") ? "a" : "b").repeat(64));
    process.exit(0);
  }
  if (!args.includes("--json") || args[args.indexOf("--host")+1] !== "first") process.exit(2);
  console.log(JSON.stringify({ status:"available", observedAt:"2026-01-02T00:00:00.000Z",
    defaultModel:global ? "default" : "sonnet", defaultMode:"plan", modes:[{id:"plan",label:"Plan"},{id:"auto",label:"Auto"}],
    models:[{id:"default",label:"Default (Opus)",thinkingOptions:[]},
      {id:"sonnet",label:"Sonnet",defaultThinkingOptionId:"low",thinkingOptions:[{id:"low",label:"Low"}]}] }));
} else if (args[0] === "models") {
  if (args.join(" ") !== "models grok --json --host first" || process.env.CLI_REMOTE_SSH !== "test ssh") process.exit(2);
  if (process.env.CENTER_MODELS === "fail") {
    console.log(JSON.stringify({ status:"error",reason:"login",details:"private" }));
    process.exit(1);
  }
  console.log(JSON.stringify({ status:"available",observedAt:"2026-01-02T00:00:00.000Z",
    staleReason:process.env.CENTER_MODELS==="stale" ? "network" : undefined,
    defaultModel:"a",modes:[{id:"auto",label:"Auto"},{id:"manual",label:"Manual"}],
    models:[{id:"default",label:"Auto",thinkingOptions:[]},{id:"a",label:"A",defaultThinkingOptionId:"high",
      thinkingOptions:[{id:"high",label:"High"}],secret:"private"}] }));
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
  if (backend === "dsh") {
    console.log(JSON.stringify({dsh:{status:"available",observedAt:"2026-01-02T00:00:00.000Z",windows:[],totals:[
      {currency:"CNY",balance:host==="bad" ? "invalid" : refresh ? "0" : "1234.56"},
      {currency:"USD",balance:"-0.01"},
    ],balances:[
      {kind:"recharge",currency:"CNY",formatted:refresh ? "¥0.00" : "¥1,234.56",secret:"private"},
      {kind:"bonus",currency:"CNY",formatted:refresh ? "¥0.00" : "<¥0.01"},
      {kind:"recharge",currency:"USD",formatted:"-$0.01"},
    ]}}));
    process.exit(0);
  }
  const weekly = {id:"week",label:"Weekly",summary:true,usedPct:80,remainingPct:20,
    resetsAt:null,durationSeconds:604800};
  const five = {id:"short",label:"5h",summary:true,usedPct:0,remainingPct:100,
    resetsAt:"2099-01-01T00:00:00.000Z",durationSeconds:18000};
  console.log(JSON.stringify({[backend]:{
    status:"available", plan:"pro", observedAt:"2026-01-02T00:00:00.000Z",
    windows:refresh === "--refresh" ? [five, weekly] : [weekly],
    staleReason:host==="stale" ? "timeout" : undefined, accountId:"private"
  }}));
} else if (args[0] === "update") {
  if (process.env.CLI_REMOTE_PROGRESS === "1") {
    console.error("cli-remote: stage runtime");
    console.error("cli-remote: 25% 2.0 MiB/8.0 MiB 1.0 MiB/s ETA 6s");
    console.error("cli-remote: 3.0 MiB 1.0 MiB/s private");
    console.error("cli-remote: 3.0 MiB 1.0 MiB/s");
  }
  console.log(args.join(" "));
} else if (args.at(-1) === "doctor") {
  console.log(args.join(" "));
  if (args[0] === "codex") {
    console.error("unrelated startup warning");
    console.error("cli-remote: worker sandbox failed: Permission denied");
    process.exitCode = 1;
  }
} else {
  let model="first", effort="low", mode="manual", fast="on";
  if (process.env.LAUNCHES) fs.appendFileSync(process.env.LAUNCHES,JSON.stringify({args,cwd:process.cwd()})+"\\n");
  const options=()=>[
    ...((process.env.LAUNCHES || ["grok","dsh"].includes(args[0])) ? [{id:"mode",name:"Mode",type:"select",category:"mode",currentValue:mode,
      options:["manual","auto","full-access"].map(value => ({ value, name:value }))}] : []),
    {id:"model",name:"Model",type:"select",category:"model",currentValue:model,
      options:[...["first","denied","second","basic"].map(value=>({value,name:value})),
        ...(process.env.ALIAS ? [{value:"default",name:process.env.ALIAS}] : [])]},
    ...(model==="basic" ? [] : [{id:"effort",name:"Effort",type:"select",category:"thought_level",currentValue:effort,
      options:(model==="first"?["low"]:["medium","high"]).map(value=>({value,name:value}))}]),
    ...(process.env.FAST_TEST && model==="first" ? [{id:"fast",name:"Fast",type:"select",currentValue:fast,
      options:["off","on"].map(value=>({value,name:value}))}] : []),
  ];
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params} = JSON.parse(line);
    if (id === undefined) return;
    let result = {};
    if (method === "initialize") result = {protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{list:{}},
      ...(process.env.PROMPT_TEST ? {_meta:{cliRemoteAppendPrompt:1}} : {})}};
    if (process.env.PROMPT_TEST && (method === "session/new" || method === "session/load")) {
      const expected = method === "session/load" ? "Reload instructions" : "Profile\\n\\nPlugin instructions";
      if (params._meta?.cliRemoteAppendPrompt !== expected || process.env.CLI_REMOTE_SESSION_POLICY) process.exit(3);
    }
    if (method === "session/prompt") {
      for (const text of ["\`\`\`mer", "maid\\nA --> B\\n\`\`\`\\n", "[音频](./demo.wav)"]) {
        console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}}));
      }
      result={stopReason:"end_turn"};
    }
    if (method === "session/load") {
      if(params.sessionId!=="session-1" || params.cwd!==process.cwd()) process.exit(2);
      for(const [sessionUpdate,text] of [["user_message_chunk","Question"],["agent_message_chunk","Answer"]]) {
        console.log(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:params.sessionId,
          update:{sessionUpdate,content:{type:"text",text}}}}));
      }
      result={configOptions:options()};
    }
    if (method === "session/new") {
      fs.appendFileSync(process.env.TRACE,JSON.stringify({
        args, cwd:process.cwd(), requested:params.cwd, ssh:process.env.CLI_REMOTE_SSH,
        reviewMs:process.env.CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS,
        ...(process.env.PROBE ? {track:process.env.CLI_REMOTE_TRACK,state:process.env.XDG_STATE_HOME}:{})
      })+"\\n");
      result = {sessionId:"local",configOptions:options()};
    }
    if (method === "session/set_config_option") {
      if (process.env.FAST_TEST && !options().some(o=>o.id===params.configId)) {
        console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32602,message:"Unknown config option: "+params.configId}}));
        return;
      }
      if (params.configId==="fast") fast=params.value;
      if (params.value === "denied") {
        console.log(JSON.stringify({jsonrpc:"2.0",id,error:{code:-32603,message:"rejected"}}));
        return;
      }
      if (params.configId==="model") {
        model=params.value;
        effort=model==="first"?"low":"medium";
      } else if (params.configId==="effort") effort=params.value; else if (params.configId==="mode") mode=params.value;
      result={configOptions:options()};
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
  assert.deepEqual(launch(settings, "dsh").args, ["dsh", "--daemon"]);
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
    binding: "default",
    features: ["backend-doctor", "connections", "codex-mode"],
    version: "1.2.0",
    centerVersion: "1.3.0",
  });
  const stages: string[] = [];
  assert.equal((await sync(c, undefined, stage => stages.push(stage))).output, "update --host override");
  assert.deepEqual(stages, ["runtime", "25% 2.0 MiB/8.0 MiB 1.0 MiB/s ETA 6s", "3.0 MiB 1.0 MiB/s"]);
  assert.deepEqual(stages.map(transferPercent), [undefined, 25, undefined]);
  assert.deepEqual(["0% starting", "100% done", "101% invalid"].map(transferPercent), [0, 100, undefined]);
  assert.equal((await sync({ ...c, host: "" })).output, "update --host default");
  assert.equal((await doctor(c, "cc")).output, "cc --host override --daemon doctor");
  const sandbox = await doctor(c, "codex");
  assert.equal(sandbox.ok, false);
  assert.match(sandbox.output, /^cli-remote: worker sandbox failed/);
});

function request(connection: ProviderConnection, input: ProviderInput & {requestId: string}) {
  return new Promise<ProviderEvent>((resolve, reject) => {
    const off = connection.onEvent(event => {
      if (!("requestId" in event) || event.requestId !== input.requestId) return;
      if (event.type === "catalog" || event.type === "sessions" || event.type === "session.ready" || event.type === "request.completed") {
        off();
        resolve(event);
      } else if (event.type === "request.failed") {
        off();
        reject(new Error(event.error.message));
      }
    });
    connection.send(input).catch(error => { off(); reject(error); });
  });
}

async function open(connection: ProviderConnection, cwd: string, id: string) {
  await request(connection, {
    type: "session.open",
    sessionId: id,
    requestId: id,
    history: "skip",
    config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: true },
  });
}

for (const backend of backends)
  test(backend + " discovers models before project selection without changing a live session", { timeout: 15_000 }, async t => {
    const { command, dir, cleanup } = fixture();
    t.after(cleanup);
    const c = connectionSchema.parse({ command, host: "first" });
    const agent = provider(backend, async () => c);
    const trace = join(dir, "catalog-trace");
    const launch = { command, args: [], env: { TRACE: trace, PROBE: "1" } };
    const key = () => agent.getCatalogCacheKey!({ scope: "global", launch });
    const original = await key();
    assert.equal(agent.catalogRefresh, "on_demand");
    assert.match(original!, /^[a-f0-9]{64}$/);
    assert.equal(await key(), original);
    assert.equal(await agent.getCatalogCacheKey!({ scope: "global",
      launch: { ...launch, env: { ...launch.env, PASEO_AGENT_ID: "transient" } },
    }), original);
    c.sshCommand = "ssh -p 2022";
    assert.notEqual(await key(), original);
    c.sshCommand = "";
    assert.notEqual(await agent.getCatalogCacheKey!({ scope: "workspace", cwd: dir, launch }), original);
    const connection = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
    t.after(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent(event => events.push(event));
    const global = await request(connection, { type: "catalog", requestId: "global" });
    assert.equal(global.type, "catalog");
    assert.equal(global.catalog.defaultModel, "first");
    assert.equal(global.catalog.models[0].label, "Default (first)");
    assert.equal(global.catalog.models[0].thinkingOptions?.[0].label, "Default (low)");
    assert.equal(global.catalog.models[1].thinkingOptions?.[0].label, "medium");
    assert.deepEqual(global.catalog.models.map(m => [m.id, m.thinkingOptions?.map(o => o.id), m.defaultThinkingOptionId]), [
      ["first", ["low"], "low"], ["second", ["medium", "high"], "medium"], ["basic", [], undefined],
    ]);
    assert.deepEqual(events.map(e => e.type), ["catalog"]);
    await request(connection, { type: "session.open", requestId: "user", sessionId: "real", history: "skip",
      config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true, model: "second", thinkingOption: "high" } });
    const config = events.find(e => e.type === "session.config");
    assert.equal(config?.config.model, "second");
    assert.equal(config?.config.thinkingOption, "high");
    c.host = "other";
    assert.notEqual(await key(), original);
    await request(connection, { type: "catalog", requestId: "project", cwd: dir });
    assert.equal(events.filter(e => e.type === "session.config").length, 1);
    await assert.rejects(connection.send({ type: "catalog", requestId: "bad", cwd: "." }), /project directory/);
    await assert.rejects(connection.send({ type: "sessions", requestId: "bad-dir", cwd: "." }), /project directory/);
    const local = await request(connection, { type: "sessions", requestId: "scoped", cwd: dir, query: "project" });
    assert.equal(local.type, "sessions");
    assert.deepEqual(local.sessions, [{ persistence: { version: 1, data: { sessionId: "session-1" } },
      title: "Project notes", cwd: dir, updatedAt: "2026-01-01T00:00:00.000Z" }]);
    const [probe, user, project] = readFileSync(trace, "utf8").trim().split("\n").map(row => JSON.parse(row));
    assert.equal(probe.cwd, probe.requested);
    assert.notEqual(probe.cwd, dir);
    assert.equal(probe.track, "off");
    assert.equal(user.track, "on");
    assert.equal(user.cwd, dir);
    assert.equal(project.cwd, dir);
    assert.equal(project.track, "off");
    assert.equal(project.args[2], "other");
    for (const state of [probe.state, project.state]) assert.equal(existsSync(state), false);
    c[backend] = false;
    await assert.rejects(request(connection, { type: "catalog", requestId: "disabled" }), /Could not load/);
  });

test("canceling discovery does not publish a late catalog or close the user's session", { timeout: 10000 }, async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, host: "first" });
  const trace = join(dir, "trace");
  const agent = provider("codex", async () => c);
  const connection = await agent.connect({
    launch: { command, args: [], env: { TRACE: trace } },
    capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  try {
    await open(connection, dir, "live");
    const events: ProviderEvent[] = [];
    connection.onEvent(event => events.push(event));
    await connection.send({ type: "catalog", requestId: "cancel-me" });
    await connection.send({ type: "request.cancel", requestId: "cancel-me" });
    await request(connection, { type: "session.configure", sessionId: "live", requestId: "change",
      changes: { model: "second", thinkingOption: "high" } });
    assert.equal(events.find(e => e.type === "session.config")?.config.thinkingOption, "high");
    assert.equal(events.some(e => "requestId" in e && e.requestId === "cancel-me"), false);
  } finally { await connection.close(); }
});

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
      // A workspace without a directory must never inherit the daemon's cwd.
      await assert.rejects(open(connection, "", "no-directory"), /project directory/);
      await open(connection, a, "a");
      c.host = "second";
      c.codexReviewSeconds = "765";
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
          ...(backend === "codex" && i ? { reviewMs: "765000" } : {}),
          ssh: "ssh -p 2222",
          args: [backend, "--host", i ? "second" : "first", "--daemon"],
        })),
      );
    } finally {
      await connection.close();
    }
  });

test("Claude skips only stale Fast off after model selection on open, reload and configure", async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command });
  const connection = await provider("cc", async () => c).connect({
    launch: { command, args: [], env: { TRACE: join(dir, "trace"), LAUNCHES: join(dir, "starts"), FAST_TEST: "yes" } },
    capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  t.after(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent(event => events.push(event));
  const current = () => events.filter(e => e.type === "session.config").at(-1)?.config;
  const fast = () => current()?.settings?.find(s => s.id === "fast");
  const config = { cwd: dir, env: {}, mcpServers: {}, persist: true, model: "second", mode: "auto",
    thinkingOption: "high", settings: { fast: "off" } };
  await request(connection, { type: "session.open", sessionId: "new", requestId: "open", history: "skip", config });
  assert.equal(current()?.model, "second");
  assert.equal(current()?.mode, "auto");
  assert.equal(current()?.thinkingOption, "high");
  assert.equal(fast(), undefined);
  await request(connection, { type: "session.open", sessionId: "load", requestId: "reload", history: "replay",
    persistence: { version: 1, data: { sessionId: "session-1" } }, config: { ...config, settings: { fast: false } } });
  const change = (requestId: string, changes: { model?: string; settings: Record<string, string | boolean> }) =>
    request(connection, { type: "session.configure", sessionId: "load", requestId, changes });
  await change("unsupported-off", { settings: { fast: "off" } });
  await assert.rejects(change("unsupported-on", { settings: { fast: "on" } }), /Unknown config option: fast/);
  await assert.rejects(change("other", { settings: { other: false } }), /Unknown config option: other/);
  await change("supported-off", { model: "first", settings: { fast: "off" } });
  assert.equal(fast()?.value, "off");
  await change("supported-on", { settings: { fast: "on" } });
  assert.equal(fast()?.value, "on");
});

test("Paseo passes session instructions on open and reload and preserves streamed Markdown", { timeout: 10000 }, async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command });
  const connection = await provider("codex", async () => c).connect({
    launch: { command, args: [], env: { TRACE: join(dir, "trace"), PROMPT_TEST: "yes" } },
    capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  t.after(() => connection.close());
  const config = { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true };
  await request(connection, { type: "session.open", requestId: "new", sessionId: "new", history: "skip",
    config: { ...config, systemPrompt: "Profile\n\nPlugin instructions" } });
  let text = "";
  const turn = new Promise<void>(resolve => connection.onEvent(event => {
    if (event.type === "timeline.item" && event.item.type === "assistant_message") text = event.item.text;
    if (event.type === "session.turn" && event.state === "completed") resolve();
  }));
  await connection.send({ type: "session.prompt", sessionId: "new",
    prompt: { clientMessageId: "message", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "Draw" }] } } });
  await turn;
  assert.equal(text, "```mermaid\nA --> B\n```\n[音频](./demo.wav)");
  await request(connection, { type: "session.open", requestId: "load", sessionId: "load", history: "replay",
    persistence: { version: 1, data: { sessionId: "session-1" } }, config: { ...config, systemPrompt: "Reload instructions" } });
});

test("Claude catalogs distinguish global and project scope, modes and edited preferences", async t => {
  const { command, cleanup, dir } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, host: "first" });
  const agent = provider("cc", async () => c);
  const launch = { command, args: [], env: { CENTER_MODELS: "yes" } };
  const globalKey = await agent.getCatalogCacheKey!({ launch, scope: "global" });
  const key = () => agent.getCatalogCacheKey!({ launch, scope: "workspace", cwd: dir });
  const original = await key();
  assert.notEqual(original, globalKey);
  writeFileSync(command + ".edited", "");
  assert.notEqual(await key(), original);
  assert.equal(await agent.getCatalogCacheKey!({ launch, scope: "global" }), globalKey);
  const conn = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
  t.after(() => conn.close());
  const global = await request(conn, { type: "catalog", requestId: "global" });
  assert.equal(global.type, "catalog");
  assert.equal(global.catalog.defaultModel, "default");
  const project = await request(conn, { type: "catalog", requestId: "project", cwd: dir });
  assert.equal(project.type, "catalog");
  assert.equal(project.catalog.defaultMode, "plan");
  assert.equal(project.catalog.defaultModel, "sonnet");
  assert.equal(project.catalog.defaultThinkingOption, "low");
  assert.equal(project.catalog.models[0].label, "Default (Opus)");
  c.ccMode = "auto";
  const override = await request(conn, { type: "catalog", requestId: "override", cwd: dir });
  assert.equal(override.type, "catalog");
  assert.equal(override.catalog.defaultMode, "auto");
});

test("Grok uses the center catalog without opening a worker session and preserves mode and defaults", async t => {
  const { command, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, host: "first", sshCommand: "test ssh", grokMode: "manual" });
  const agent = provider("grok", async () => c);
  for (const state of ["ok", "stale", "fail"]) {
    const launch = { command, args: [], env: { CENTER_MODELS: state } };
    const conn = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
    t.after(() => conn.close());
    const pending = request(conn, { type: "catalog", requestId: state });
    if (state === "fail") {
      await assert.rejects(pending, /Sign in with grok login/);
      continue;
    }
    const event = await pending;
    assert.equal(event.type, "catalog");
    const { catalog } = event;
    assert.equal(catalog.defaultMode, "manual");
    assert.equal(catalog.models[0].label, "Auto");
    assert.equal(catalog.models[1].label, "Default (A)" + (state === "stale" ? " · Stale 2026-01-02T00:00:00.000Z" : ""));
    assert.equal(catalog.models[1].thinkingOptions?.[0].label, "Default (High)");
    assert.equal(catalog.defaultThinkingOption, "high");
    assert.equal(JSON.stringify(event).includes("private"), false);
  }
});

test("stale Grok reports keep the original timestamp and skip alerts", async t => {
  const { command, cleanup } = fixture();
  t.after(cleanup);
  let alerts = 0;
  const source = usageSource("grok", async () => connectionSchema.parse({ command, host: "stale", sshCommand: "test ssh" }),
    async () => { alerts++; });
  const [account] = await source.discover({ kind: "global" });
  const result = await source.fetch(account.input);
  assert.equal(result.status, "available");
  assert.match(result.planLabel!, /Stale/);
  assert.equal(result.details?.[0].value, "2026-01-02T00:00:00.000Z");
  assert.equal(alerts, 0);
});

test("DSH account balances populate native Usage without percentage windows", async t => {
  const { command, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, sshCommand: "test ssh" });
  const source = usageSource("dsh", async () => c);
  const [account] = await source.discover({ kind: "global" });
  assert.equal(account.provider, ids.dsh);
  const result = await source.fetch(account.input);
  assert.equal(result.status, "available");
  assert.deepEqual(result.windows, []);
  assert.deepEqual(result.balances, [
    { id: "total-cny", label: "Total (CNY)", shortLabel: "", unit: "credits", remaining: 1234.56 },
    { id: "total-usd", label: "Total (USD)", shortLabel: "", unit: "usd", remaining: -0.01 },
  ]);
  assert.deepEqual(result.details?.map(d => [d.id, d.value]), [
    ["recharge-cny", "¥1,234.56"], ["bonus-cny", "<¥0.01"], ["recharge-usd", "-$0.01"],
  ]);
  assert.equal(JSON.stringify(result).includes("private"), false);
  const refreshed = await source.fetch(account.input);
  assert.equal(refreshed.status, "available");
  assert.equal(refreshed.details?.[0].value, "¥0.00");
  assert.equal(refreshed.balances?.[0].remaining, 0);
  assert.equal(refreshed.balances?.[0].id, result.balances?.[0].id);
  c.host = "bad";
  const [bad] = await source.discover({ kind: "global" });
  assert.equal((await source.fetch(bad.input)).status, "error");
  c.dsh = false;
  assert.deepEqual(await source.discover({ kind: "global" }), []);
});

for (const backend of meteredBackends) {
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

test("quota warnings are opt-in, window-specific, deduplicated and reset with the subscription", async () => {
  const c = connectionSchema.parse({});
  assert.equal(c.alerts, false);
  assert.equal(c.threshold, 20);
  for (const threshold of [0, 100, 20.5]) assert.equal(connectionSchema.safeParse({ threshold }).success, false);
  const sent: string[] = [];
  const notify = quotaAlerts(async message => {
    sent.push(message.title + message.body);
    return { status: "sent", notificationId: String(sent.length) };
  });
  const check = (remainingPct: number, resetsAt = "2099-01-01T00:00:00Z", id = "week") =>
    notify(c, "cc", "center", { status: "available", windows: [{ id, label: id, remainingPct, resetsAt }] });
  await check(10);
  c.alerts = true;
  await check(22);
  assert.equal(sent.length, 0);
  await check(20);
  await check(19);
  await check(0);
  await check(0);
  await check(12, "2099-01-01T00:00:00Z", "5h");
  await check(12, "2099-01-08T00:00:00Z");
  assert.equal(sent.length, 4);
  assert.match(sent[1], /Exhausted/);
  assert.match(sent[2], /5h/);
  assert.match(sent[3], /2099-01-08/);
});

test("quota alerts reuse native Usage readings, including after a refresh", async t => {
  const fixtureCli = fixture();
  t.after(fixtureCli.cleanup);
  const c = connectionSchema.parse({ command: fixtureCli.command, sshCommand: "test ssh", host: "center" });
  const source = usageSource("cc", async () => c);
  const [account] = await source.discover({ kind: "global" });
  const report = await source.fetch(account.input);
  assert.equal(await source.current(), report);
  const fresh = await source.fetch(account.input);
  assert.equal(fresh.status, "available");
  assert.equal(fresh.windows.length, 2);
  assert.equal(await source.current(), fresh);
  c.cc = false;
  assert.equal((await source.current()).status, "error");
});

test("cleanup needs a fresh one-use confirmation matching the worker preview", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const clean = maintenance(async () => connectionSchema.parse({ command: f.command }));
  await assert.rejects(clean("unknown"));
  const preview = await clean();
  assert.equal(preview.apply, false);
  assert.ok(preview.token);
  writeFileSync(f.command + ".changed", "");
  await assert.rejects(clean(preview.token));
  assert.throws(() => readFileSync(f.command + ".applied"));
  const current = await clean();
  assert.equal((await clean(current.token)).apply, true);
  assert.equal(readFileSync(f.command + ".applied", "utf8"), "yes");
  await assert.rejects(clean(current.token));
});

test("project diagnosis uses the host workspace, respects disabled providers and retains nonzero JSON", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const c = connectionSchema.parse({ command: f.command, cc: false, grok: false, dsh: false, codexDaemon: false });
  const handlers = new Map<string, Function>();
  const stop = dashboard({
    registerUsageSource() {},
    handle(contract: { name: string }, fn: Function) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext, async () => c);
  t.after(stop);
  const events: any[] = [];
  const ctx = { signal: new AbortController().signal, push: async (e: unknown) => { events.push(e); },
    paseo: { workspaces: { ref: () => ({ refresh: async () => ({ id: "project", workspaceDirectory: f.dir }) }) } } };
  const action = handlers.get(work.name)!;
  assert.equal(work.input.safeParse({ workspaceId: "project", action: "doctor", cwd: "/" }).success, false);
  assert.equal(links.input.safeParse({ workspaceId: "project", command: "echo" }).success, false);
  await assert.rejects(action({ workspaceId: "different", action: "doctor" }, ctx));
  await action({ workspaceId: "project", action: "doctor" }, ctx);
  const trace = JSON.parse(readFileSync(f.command + ".trace", "utf8"));
  assert.equal(trace.cwd, f.dir);
  assert.deepEqual(trace.args, ["doctor", "--host", "default", "--backend", "codex", "--json", "--codex-direct"]);
  assert.equal(events.at(-1).ok, false);
  assert.equal(events.find(e => e.report).report.checks[0].detail, "sandbox");
  assert.ok(!JSON.stringify(events).includes("private"));
  c.codexMode = "full-access";
  c.cc = true;
  await action({ workspaceId: "project", action: "codex" }, ctx);
  const lines = readFileSync(f.command + ".trace", "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]).args, [...trace.args, "--codex-mode", "full-access"]);
  await action({ workspaceId: "project", action: "codex", sessionMode: "read-only" }, ctx);
  const session = JSON.parse(readFileSync(f.command + ".trace", "utf8").trim().split("\n").at(-1)!);
  assert.deepEqual(session.args, [...trace.args, "--codex-mode", "read-only"]);
  assert.equal(c.codexMode, "full-access");
  writeFileSync(f.command + ".legacy", "");
  await assert.rejects(action({ workspaceId: "project", action: "codex" }, ctx), /Update/);
});

test("subscriptions isolate active agents by workspace and host and report legacy workers", { timeout: 5000 }, async t => {
  const f = fixture();
  t.after(f.cleanup);
  const handlers = new Map<string, Function>();
  const stop = dashboard({
    registerUsageSource() {},
    handle(contract: { name: string }, fn: Function) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext, async () => connectionSchema.parse({ command: f.command }));
  t.after(stop);
  const snapshot = async (agentId?: string, retryOnly = false) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const events: { unavailable: boolean; connections: { id: string }[] }[] = [];
    await handlers.get(links.name)!({ workspaceId: "p", agentId, retryOnly }, {
      signal: controller.signal,
      push: async (e: typeof events[number]) => { events.push(e); controller.abort(); },
      paseo: { workspaces: { ref: () => ({ refresh: async () => ({ id: "p", workspaceDirectory: f.dir }) }) } },
    });
    assert.equal(events.length, 1);
    return events[0];
  };
  assert.deepEqual((await snapshot()).connections.map(row => row.id), ["one", "two"]);
  assert.deepEqual((await snapshot("agent2")).connections.map(row => row.id), ["two"]);
  assert.deepEqual((await snapshot("agent2", true)).connections, []);
  assert.deepEqual(await snapshot("other"), { unavailable: false, connections: [] });
  writeFileSync(f.command + ".review", "");
  const review = links.event.parse(await snapshot("agent2", true)).connections[0];
  assert.equal(review.id, "two");
  assert.deepEqual(review.autoReview, { count: 1, since: 1000, timeoutMs: 600000 });
  assert.deepEqual((await snapshot("other", true)).connections, []);
  writeFileSync(f.command + ".retry", "");
  const retry = await snapshot("agent2", true);
  assert.deepEqual(retry.connections.map(row => row.id), ["two"]);
  assert.equal(links.event.parse(retry).connections[0].nextAttemptAt, 5000);
  assert.deepEqual((await snapshot("other", true)).connections, []);
  writeFileSync(f.command + ".legacy", "");
  assert.deepEqual(await snapshot(), { unavailable: true, connections: [] });
});

test("Codex permission defaults are explicit and scoped to Codex launches", () => {
  const c = connectionSchema.parse({ command: process.execPath });
  assert.equal(c.codexMode, "upstream");
  const key = "CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS";
  assert.equal(launch(c, "codex", { [key]: "100" }).env[key], "100");
  for (const secs of ["0", "900", "4294967"]) {
    const custom = connectionSchema.parse({ ...c, codexReviewSeconds: secs });
    assert.equal(launch(custom, "codex", {}).env[key], String(Number(secs) * 1000));
    assert.equal(launch(custom, "cc", {}).env[key], undefined);
  }
  for (const codexReviewSeconds of ["-1", "1.2", "foo", "4294968"])
    assert.equal(connectionSchema.safeParse({ codexReviewSeconds }).success, false);
  assert.equal(connectionSchema.safeParse({ codexMode: "bogus" }).success, false);
  for (const codexMode of ["read-only", "workspace-write", "agent", "full-access"] as const) {
    assert.deepEqual(launch({ ...c, codexMode }, "codex").args, ["codex", "--daemon", "--mode", codexMode]);
    assert.deepEqual(launch({ ...c, codexMode }, "cc").args, ["cc", "--daemon"]);
    assert.deepEqual(launch({ ...c, codexMode }, "grok").args, ["grok", "--daemon"]);
  }
});

test("full access requires a matching session and successful capability check, never retries on refusal", async () => {
  const report: Report = { ok: false, version: "1", upstreams: [], checks: [
    { name: "ssh", result: "ok", detail: "" },
    { name: "codex sandbox", result: "fail", detail: "" },
    { name: "codex full access", result: "ok", detail: "" },
  ] };
  const calls: string[] = [];
  const target = { agent: { provider: ids.codex, mode: "read-only" }, async setMode(mode: string) { calls.push(mode); } };
  assert.equal(canOfferFullAccess(report), true);
  assert.equal(canOfferFullAccess({ ...report, checks: [...report.checks, { name: "codex account", result: "fail", detail: "" }] }), false);
  assert.equal(canOfferFullAccess({ ...report, checks: report.checks.slice(0, 2) }), false);
  await assert.rejects(confirmFullAccess(target, report, "agent"));
  await assert.rejects(confirmFullAccess({ ...target, agent: { ...target.agent, provider: ids.cc } }, report, "read-only"));
  assert.equal(calls.length, 0);
  await confirmFullAccess(target, report, "read-only");
  assert.deepEqual(calls, ["agent-full-access"]);
  const denied = { ...target, async setMode(mode: string) { calls.push(mode); throw new Error("denied"); } };
  await assert.rejects(confirmFullAccess(denied, report, "read-only"), /denied/);
  assert.equal(calls.length, 2);
});

test("provider and usage icons share distinct, self-contained remote marks", () => {
  const read = async () => connectionSchema.parse({});
  const marks = backends.map(backend => {
    const path = provider(backend, read).icon;
    assert.ok(typeof path === "string");
    assert.equal(usageSource(backend, read).icon, path);
    const svg = readFileSync(new URL("../" + path, import.meta.url), "utf8");
    assert.equal(findSvgIconProblem(svg), null);
    assert.match(svg, /currentColor/);
    return svg;
  });
  assert.equal(new Set(marks).size, backends.length);
});

test("model aliases stay distinct from a concrete startup model", async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  for (const [backend, alias] of [["cc", "Default (Opus)"], ["grok", "Auto"]] as const) {
    const agent = provider(backend, async () => connectionSchema.parse({ command, host: "first" }));
    const launch = { command, args: [], env: { TRACE: join(dir, "trace"), ALIAS: alias } };
    const connection = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
    t.after(() => connection.close());
    const event = await request(connection, { type: "catalog", requestId: "aliases" });
    assert.equal(event.type, "catalog");
    assert.equal(event.catalog.models.find(m => m.id === "default")?.label, alias);
    assert.equal(event.catalog.models[0].label, backend === "cc" ? "first" : "Default (first)");
  }
});

test("connection panel follows live choices only for the owning workspace and agent", async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const active = selections();
  const agent = provider("cc", async () => connectionSchema.parse({ command, host: "first" }), active);
  const launch = { command, args: [], env: { TRACE: join(dir, "trace") } };
  const connection = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
  t.after(() => connection.close());
  const row = linkSchema.parse({ id: "link", backend: "cc", workspaceId: "w", agentId: "a", host: "first",
    workerId: "worker", version: "0.1.7", state: "connected", transport: "daemon", started: 1, changed: 1, attempts: 0 });
  let updates = 0;
  const watch = active.watch([row, { ...row, workspaceId: "other" }, { ...row, agentId: "other" },
    { ...row, backend: "grok" }], () => updates++);
  t.after(watch.stop);
  const env = { PASEO_AGENT_ID: "a", PASEO_WORKSPACE_ID: "w" };
  await request(connection, { type: "session.open", requestId: "start", sessionId: "s", history: "skip",
    config: { cwd: dir, env, mcpServers: {}, settings: {}, persist: true } });
  assert.equal(watch.snapshot()[0].effort, "low");
  await request(connection, { type: "session.configure", requestId: "switch", sessionId: "s",
    changes: { model: "second", thinkingOption: "high" } });
  assert.equal(watch.snapshot()[0].model, "second");
  assert.deepEqual(watch.snapshot().map(r => r.effort), ["high", undefined, undefined, undefined]);
  assert.ok(updates >= 2);
  await connection.close();
  assert.equal(watch.snapshot()[0].model, undefined);
});

test("preflight only applies to our four providers in the new workspace composer", () => {
  for (const backend of backends) {
    assert.equal(remoteDraft("new-workspace", ids[backend]), backend);
    assert.equal(remoteDraft("agent", ids[backend]), undefined);
    assert.equal(remoteDraft("draft", ids[backend]), undefined);
  }
  for (const other of [null, "codex", "cli-remote-other"]) {
    assert.equal(remoteDraft("new-workspace", other), undefined);
  }
  const local = { role: "worker" as const, version: "1" };
  const worker = { ...local, host: "center", centerVersion: "1", centerDaemon: true };
  assert.equal(health(), "checking");
  assert.equal(health(local), "unbound");
  assert.equal(health(worker), "ready");
  assert.equal(health(worker, true), "failed");
  assert.equal(health({ ...worker, centerVersion: "2" }), "mismatch");
  assert.equal(health({ ...worker, centerDaemon: undefined }), "unknown");
  assert.equal(health({ ...worker, centerDaemon: false }), "stopped");
  assert.equal(health({ ...worker, centerDaemon: false }, false, true), "ready");
});

test("the dashboard registers only native Usage sources for quota and balance display", t => {
  const sources: string[] = [];
  const handlers: string[] = [];
  const stop = dashboard({
    registerUsageSource(source: { id: string }) { sources.push(source.id); },
    handle(contract: { name: string }) { handlers.push(contract.name); },
  } as unknown as PluginServerContext, async () => connectionSchema.parse({}));
  t.after(stop);
  assert.deepEqual(sources, backends.map(b => ids[b]));
  assert.ok(!handlers.includes("worker.quotas"));
});

test("worker diagnostics run in the home directory and reject project or session overrides", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const handlers = new Map<string, Function>();
  const stop = dashboard({
    registerUsageSource() {},
    handle(contract: { name: string }, fn: Function) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext, async () =>
    connectionSchema.parse({ command: f.command, cc: false, dsh: false, grok: false }));
  t.after(stop);
  const ctx = { signal: new AbortController().signal, push: async () => {} };
  const run = handlers.get(work.name)!;
  assert.equal(work.input.safeParse({ action: "doctor", cwd: "/" }).success, false);
  await assert.rejects(run({ action: "codex" }, ctx), /workspace/);
  await run(work.input.parse({ action: "doctor" }), ctx);
  assert.equal(JSON.parse(readFileSync(f.command + ".trace", "utf8")).cwd, homedir());
});

test("worker overview reads only tracked workspaces and filters by project, agent and center", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const active = selections();
  const read = async () => connectionSchema.parse({ command: f.command });
  const handlers = new Map<string, Function>();
  const stop = dashboard({
    registerUsageSource() {},
    handle(contract: { name: string }, fn: Function) { handlers.set(contract.name, fn); },
  } as unknown as PluginServerContext, read, active);
  t.after(stop);
  let found = true;
  const ctx = { paseo: { workspaces: { ref: (id: string) => ({
    refresh: async () => found ? { id, workspaceDirectory: f.dir } : null,
  }) } } };
  const snapshot = async () => workerLinks.output.parse(await handlers.get(workerLinks.name)!({}, ctx));
  assert.equal(workerLinks.input.safeParse({ workspaceId: "p" }).success, false);
  assert.deepEqual(await snapshot(), { connections: [], incomplete: false });
  const connection = await provider("cc", read, active).connect({
    launch: { command: f.command, args: [], env: { TRACE: join(f.dir, "trace") } },
    capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  t.after(() => connection.close());
  const env = { PASEO_AGENT_ID: "agent1", PASEO_WORKSPACE_ID: "p" };
  await request(connection, { type: "session.open", requestId: "start", sessionId: "s", history: "skip",
    config: { cwd: f.dir, env, mcpServers: {}, settings: {}, persist: true } });
  assert.deepEqual((await snapshot()).connections.map(r => r.id), ["one"]);
  found = false;
  assert.deepEqual(await snapshot(), { connections: [], incomplete: true });
  await connection.close();
  assert.deepEqual(await snapshot(), { connections: [], incomplete: false });
});

test("simultaneous status requests share reads without retaining stale results", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const c = connectionSchema.parse({ command: f.command });
  await Promise.all(backends.map(() => status(c, true)));
  const reads = () => readFileSync(f.command + ".reads", "utf8").trim().split("\n");
  assert.deepEqual(reads(), ["status --json", "status --json --host default"]);
  writeFileSync(f.command + ".legacy", "");
  assert.equal((await status(c, false)).features, undefined);
  assert.equal(reads().length, 3);
});

test("each shared probe resolves the current binding once and preserves local details on SSH failure", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const c = connectionSchema.parse({ command: f.command });
  const monitor = healthMonitor(() => probe(async () => c));
  t.after(monitor.close);
  const events: string[] = [];
  const listen = async (e: { checking: boolean; worker?: { host?: string } }) => {
    if (!e.checking) events.push(e.worker?.host ?? "");
  };
  monitor.subscribe("sidebar", listen);
  monitor.subscribe("quick", listen);
  const result = await monitor.refresh();
  assert.equal(result.worker?.centerVersion, "1.3.0");
  assert.deepEqual(events, ["default", "default"]);
  c.host = "offline";
  monitor.invalidate();
  const failed = await monitor.refresh();
  assert.equal(failed.error, "remote");
  assert.equal(failed.worker?.host, "offline");
  assert.equal(failed.worker?.binding, "default");
  assert.equal(failed.worker?.centerVersion, undefined);
  assert.deepEqual(events.slice(2), ["offline", "offline"]);
  assert.deepEqual(readFileSync(f.command + ".reads", "utf8").trim().split("\n"), [
    "status --json", "status --json --host default", "status --json", "status --json --host offline",
  ]);
});

test("global imports use only worker metadata and do not start an ACP agent", async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const c = connectionSchema.parse({ command, host: "offline" });
  const connection = await provider("dsh", async () => c).connect({
    launch: { command, args: [], env: {} }, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  t.after(() => connection.close());
  assert.ok(connection.capabilities.includes("session.list"));
  const all = await request(connection, { type: "sessions", requestId: "list" });
  assert.equal(all.type, "sessions");
  assert.equal(all.sessions[0]?.cwd, dir);
  const empty = await request(connection, { type: "sessions", requestId: "query", query: "absent" });
  assert.equal(empty.type, "sessions");
  assert.deepEqual(empty.sessions, []);
});

test("Grok and DSH default to Auto unless a worker saved a different preference", () => {
  const existing = connectionSchema.parse({ command: process.execPath, codexMode: "read-only" });
  const manual = connectionSchema.parse({ ...existing, grokMode: "manual", dshMode: "manual" });
  for (const backend of ["grok", "dsh"] as const) {
    assert.equal(existing[`${backend}Mode`], "auto");
    assert.equal(manual[`${backend}Mode`], "manual");
    for (const prefs of [existing, manual]) assert.deepEqual(launch(prefs, backend).args, [backend, "--daemon"]);
  }
});

test("permission preferences are validated independently", () => {
  const c = connectionSchema.parse({ command: process.execPath, ccMode: "acceptEdits", grokMode: "auto", dshMode: "full-access" });
  assert.equal(launch(c, "codex").args.includes("--mode"), false);
  for (const name of ["cc", "grok", "dsh"] as const)
    assert.deepEqual(launch(c, name).args, [name, "--daemon"]);
  assert.equal(connectionSchema.safeParse({ dshMode: "bypassPermissions" }).success, false);
});

test("native import replays history in the original project, then uses ACP mode selection", { timeout: 15000 }, async t => {
  const { command, dir, cleanup } = fixture();
  t.after(cleanup);
  const launches = join(dir, "starts");
  const c = connectionSchema.parse({ command, dshMode: "full-access" });
  const connection = await provider("dsh", async () => c).connect({
    launch: { command, args: [], env: { LAUNCHES: launches, TRACE: join(dir, "trace") } },
    capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION],
  });
  t.after(() => connection.close());
  const events: ProviderEvent[] = [];
  connection.onEvent(event => events.push(event));
  const result = await request(connection, { type: "sessions", requestId: "list" });
  assert.equal(result.type, "sessions");
  assert.equal(existsSync(launches), false);
  const { persistence, cwd } = result.sessions[0];
  await request(connection, { type: "session.open", sessionId: "import", requestId: "open", history: "replay",
    persistence, config: { cwd, env: {}, settings: {}, mcpServers: {}, persist: true, mode: "auto" } });
  assert.ok(!readFileSync(launches, "utf8").includes("full-access"));
  const replay = JSON.stringify(events.filter(e => e.type === "timeline.item"));
  assert.match(replay, /Question/);
  assert.match(replay, /Answer/);
  const current = () => events.filter(e => e.type === "session.config").at(-1)?.config;
  assert.equal(current()?.mode, "manual");
  await request(connection, { type: "session.configure", sessionId: "import", requestId: "switch", changes: { mode: "auto" } });
  assert.equal(current()?.mode, "auto");
  await open(connection, dir, "new");
  assert.equal(current()?.mode, "full-access");
  assert.ok(!readFileSync(launches, "utf8").includes("--mode"));
});

for (const backend of ["cc", "grok", "dsh"] as const)
  test(backend + " loads the catalog through legacy launchers and applies permissions via ACP", async t => {
    const { command, dir, cleanup } = fixture();
    t.after(cleanup);
    const c = connectionSchema.parse({ command, ccMode: "auto" });
    const agent = provider(backend, async () => c);
    const launch = { command, args: [], env: { LAUNCHES: join(dir, "starts"), TRACE: join(dir, "calls") } };
    const connection = await agent.connect({ launch, capabilities: PROVIDER_CAPABILITIES, versions: [PROVIDER_PROTOCOL_VERSION] });
    t.after(() => connection.close());
    const events: ProviderEvent[] = [];
    connection.onEvent(e => events.push(e));
    const key = () => agent.getCatalogCacheKey!({ scope: "global", launch });
    const before = await key();
    const catalog = await request(connection, { type: "catalog", requestId: "list" });
    assert.equal(catalog.type, "catalog");
    assert.ok(catalog.catalog.models.length);
    assert.equal(catalog.catalog.defaultMode, "auto");
    const current = () => events.filter(e => e.type === "session.config").at(-1)?.config.mode;
    await open(connection, dir, "first");
    assert.equal(current(), "auto");
    if (backend === "cc") c.ccMode = "default";
    else c[`${backend}Mode`] = "manual";
    assert.notEqual(await key(), before);
    await open(connection, dir, "next");
    assert.equal(current(), backend === "cc" ? "default" : "manual");
    await request(connection, { type: "session.open", sessionId: "explicit", requestId: "explicit", history: "skip",
      config: { cwd: dir, env: {}, settings: {}, mcpServers: {}, persist: true, mode: "auto" } });
    assert.equal(current(), "auto");
    assert.ok(!readFileSync(launch.env.LAUNCHES, "utf8").includes("--mode"));
  });

test("link diagnostics preserve old rows, expose only typed metadata and reject negative counters", () => {
  const legacy = { id: "a", backend: "cc", host: "box", version: "0.1.14", workerId: "id", transport: "daemon",
    state: "reconnecting", started: 10, changed: 11, attempts: 2 };
  assert.equal(linkSchema.parse(legacy).activity, undefined);
  const metrics = { ...legacy, reason: "ssh", lastContact: 11, reconnectSince: 12, pendingInputs: 3,
    replayBytes: 1024, lingerMs: 120000, reloadPending: true, activity: "approval" };
  assert.deepEqual(linkSchema.parse({ ...metrics, prompt: "private" }), { ...metrics, reconnects: 0 });
  assert.equal(linkSchema.safeParse({ ...metrics, pendingInputs: -1 }).success, false);
});

test("chat notices prioritize the disconnected transport and count down to the next attempt", () => {
  const zh = (_: string, text: string) => text;
  const en = (text: string) => text;
  const base = linkSchema.parse({ id: "one", backend: "codex", host: "center", version: "1", workerId: "worker",
    transport: "daemon", started: 0, changed: 0, attempts: 0, state: "connected" });
  assert.equal(retryNotice(base), undefined);
  const row = { ...base, upstreamRetry: { since: 1000, retryAt: 352997, overloaded: true, attempt: 1, limit: 5 } };
  const upstream = retryNotice(row)!;
  assert.equal(retryText(zh, upstream, 1000), "Codex 上游繁忙 · 352 秒后重试 (1/5)");
  assert.match(retryText(en, upstream, 350000), /Retry in 3s/);
  assert.match(retryText(zh, upstream, 353000), /正在重试/);
  const lost = retryNotice({ ...row, state: "reconnecting", reason: "ssh", attempts: 2, nextAttemptAt: 5010 })!;
  assert.equal(retryText(zh, lost, 4000), "SSH 已断开 · 2 秒后尝试重连 (2)");
  assert.match(retryText(zh, lost, 6000), /正在重连/);
  assert.equal(retryNotice({ ...row, state: "failed" }), undefined);
  assert.equal(retryNotice({ ...row, backend: "cc" }), undefined);
  const unknown = retryNotice({ ...base, upstreamRetry: { since: 1000, overloaded: false } })!;
  assert.match(retryText(zh, unknown, 4500), /已等待 3 秒，重试时间未知/);
});

test("auto review notices show the oldest wait, bounded overload and transport priority", () => {
  const zh = (_: string, text: string) => text;
  const en = (text: string) => text;
  const row = linkSchema.parse({ id: "a", backend: "codex", host: "center", version: "1", workerId: "w",
    transport: "daemon", started: 0, changed: 0, attempts: 0, state: "connected",
    autoReview: { count: 1, since: 1000, timeoutMs: 600000, busyUntil: 20000 } });
  const notice = retryNotice(row)!;
  assert.equal(retryText(zh, notice, 4500), "等待 Codex 自动审批 · 3 秒 / 上限 600 秒 · Codex 上游繁忙");
  assert.equal(retryText(en, notice, 22000), "Awaiting Codex auto review · 21s / limit 600s");
  const many = retryNotice({ ...row, autoReview: { count: 2, since: 1000, timeoutMs: 0 } })!;
  assert.equal(retryText(zh, many, 500), "2 项自动审批 · 最长等待 · 0 秒 / 不限时");
  assert.equal(retryNotice({ ...row, state: "reconnecting", reason: "ssh" })?.kind, "ssh");
  assert.equal(retryNotice({ ...row, backend: "cc" }), undefined);
  assert.equal(retryNotice({ ...row, autoReview: undefined, lastAutoReview: "timedOut" }), undefined);
});
