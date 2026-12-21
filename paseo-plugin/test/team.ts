import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { backends, ids, connectionSchema } from "../shared/settings";
import { teamSchema, teamRpc } from "../shared/team";
import { fingerprint, registerTeams, openTeam, teamConfig, teamSupport } from "../server/team";

const team = { lead: "a", members: ["b"] };
const lead = { id: "a", name: "Developer", provider: ids.cc, modeId: "plan", model: "first" };
const member = { ...lead, id: "b", name: "Reviewer", thinkingOptionId: "low", notes: "Review changes", systemPrompt: "Check tests" };
const approved = (profiles = [lead, member]) => ({ "cli-remote.team": {
  workspaceId: "one", team, approval: fingerprint(team, profiles),
} });
const marker = approved();
const request: PluginSessionOpenRequest = {
  agentId: "lead", provider: ids.cc, cwd: "/same", workspaceId: "one", reason: "create", purpose: "interactive",
  title: null, background: false, labels: {}, metadata: marker, tools: [], env: {}, mcpServers: {},
  capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
};
const launch: ProviderSessionConfig = {
  cwd: request.cwd, settings: {}, persist: true,
  env: { PASEO_AGENT_ID: "lead", PASEO_WORKSPACE_ID: "one" },
  mcpServers: {
    paseo: { type: "http", url: "http://127.0.0.1:1111/mcp/agents", headers: { Authorization: "Bearer dummy" } },
    fixture: { type: "stdio", command: "fixture" },
  },
};
const load = async () => [lead, member];

for (const from of backends) for (const to of backends) test("team " + from + " → " + to + " is a single Paseo level", async () => {
  const profiles = [{ ...lead, provider: ids[from] }, { ...member, provider: ids[to] }];
  const opened = await openTeam({ ...request, provider: ids[from], metadata: approved(profiles) }, async () => profiles);
  const main = teamConfig({ ...launch, env: { ...launch.env, ...opened!.env }, systemPrompt: "Custom lead" });
  const policy = JSON.parse(main.env.CLI_REMOTE_SESSION_POLICY);
  assert.match(policy.instructions, /Custom lead/);
  assert.match(policy.instructions, /Review changes/);
  assert.doesNotMatch(policy.instructions, /Check tests/);
  assert.doesNotMatch(main.env.CLI_REMOTE_SESSION_POLICY, /dummy/);
  assert.equal(main.mcpServers.paseo, launch.mcpServers.paseo);
  assert.equal(policy.delegation.choices.length, 1);
  const [{ args, role }] = policy.delegation.choices;
  assert.equal(role, member.name);
  assert.equal(args.provider, ids[to] + "/first");
  assert.equal(args.workspaceId, "one");
  assert.equal(args.notifyOnFinish, true);
  assert.equal(args.subscribe, undefined);
  assert.deepEqual(args.settings, { modeId: "plan", thinkingOptionId: "low", systemPrompt: "Check tests" });
  const child = { ...request, provider: ids[to], agentId: "child", metadata: {},
    labels: { ...args.labels, "paseo.parent-agent-id": "lead" } };
  for (const reason of ["create", "resume", "refresh"] as const) {
    const opened = await openTeam({ ...child, reason }, async () => assert.fail("no member roster"));
    const session = teamConfig({ ...launch, env: { ...launch.env, PASEO_AGENT_ID: "child", ...opened!.env },
      systemPrompt: args.settings.systemPrompt });
    assert.deepEqual(Object.keys(session.mcpServers), ["fixture"]);
    const leaf = JSON.parse(session.env.CLI_REMOTE_SESSION_POLICY);
    assert.deepEqual(leaf.delegation.choices, []);
    assert.match(leaf.instructions, /Check tests/);
    assert.match(leaf.instructions, /Never delegate/);
  }
  await assert.rejects(openTeam({ ...child, workspaceId: "two" }, load), /identity/);
  await assert.rejects(openTeam({ ...child, labels: args.labels }, load), /identity/);
  await assert.rejects(openTeam({ ...child, metadata: marker }, load), /identity/);
});

test("Paseo 0.22 uses a local authenticated agent endpoint and a durable subscription", async () => {
  const opened = await openTeam(request, load);
  const env = { ...launch.env, ...opened!.env };
  const at = (url: string, Authorization = "Bearer dummy") => teamConfig({ ...launch, env,
    mcpServers: { paseo: { type: "http", url, headers: { Authorization } } } });
  const url = "http://127.0.0.1:1111/_internal/mcp/agents";
  const policy = JSON.parse(at(url).env.CLI_REMOTE_SESSION_POLICY);
  const args = policy.delegation.choices[0].args;
  assert.equal(args.subscribe, true);
  assert.equal(args.notifyOnFinish, undefined);
  assert.match(policy.instructions, /AGENTS\.md/);
  assert.throws(() => at(url, " "), /authenticated/);
  assert.throws(() => at(url.replace("127.0.0.1", "example.org")), /authenticated/);
  assert.throws(() => at(url + "/other"), /authenticated/);
});

test("reject stale settings, unknown profiles, wrong parents and workspace substitutions", async () => {
  assert.equal(teamSchema.safeParse({ ...team, members: ["b", "b"] }).success, false);
  await assert.rejects(openTeam(request, async () => [lead]), /profile/);
  await assert.rejects(openTeam({ ...request, workspaceId: "two" }, load), /workspace/);
  await assert.rejects(openTeam({ ...request, labels: { "paseo.parent-agent-id": "ancestor" } }, load), /lead/);
  await assert.rejects(openTeam({ ...request, capabilities: { ...request.capabilities, disabledTools: ["create_agent"] } }, load), /Enable/);
  const env = (await openTeam({ ...request, reason: "resume" }, load))!.env;
  assert.throws(() => teamConfig({ ...launch, env: { ...launch.env, ...env, PASEO_WORKSPACE_ID: "two" } }), /identity/);
  assert.throws(() => teamConfig({ ...launch, env: { ...launch.env, ...env }, mcpServers: {} }), /authenticated/);
  const session = teamConfig({ ...launch, env: { ...launch.env, ...env } });
  const context = { systemPrompt: session.systemPrompt, agentMetadata: null };
  assert.throws(() => teamSupport.sessionOpen!(context), /Update cli-remote/);
  assert.deepEqual(teamSupport.sessionOpen!({ ...context, agentMetadata: {
    cliRemoteSessionPolicy: 1, cliRemoteAppendPrompt: 1,
  } }), {});
});

test("ordinary conversations and history readers retain their original provider behavior", async () => {
  assert.equal(await openTeam({ ...request, metadata: {} }, load), undefined);
  assert.equal(await openTeam({ ...request, purpose: "history" }, load), undefined);
  await assert.rejects(openTeam({ ...request, provider: "codex" }, load), /provider/);
  assert.equal(teamConfig(launch), launch);
  assert.deepEqual(teamSupport.sessionOpen!({ systemPrompt: "Prompt", agentMetadata: null }), {});
  assert.deepEqual(teamSupport.sessionOpen!({ systemPrompt: " ", agentMetadata: { cliRemoteAppendPrompt: 1 } }), {});
});

test("workspace RPC stores only profile references and creates a lead inside the selected workspace", async () => {
  let invoke: Function;
  const settings = connectionSchema.parse({ grok: false });
  registerTeams({
    handle(contract: { name: string }, run: Function) { if (contract.name === teamRpc.name) invoke = run; },
    addHook() { return () => {}; },
  } as unknown as PluginServerContext, async () => settings);
  const metadata = new Map<string, unknown>();
  const created: unknown[] = [];
  const reviewer = { ...member };
  const ctx = { paseo: {
    config: { get: async () => ({ config: { agentProfiles: [
      lead, reviewer, { ...member, id: "disabled", provider: ids.grok }, { ...member, id: "local", provider: "codex" },
    ] } }) },
    workspaces: { ref: (id: string) => ({
      refresh: async () => ({ id, workspaceDirectory: "/same", metadata: metadata.get(id) }),
      setMetadata: async (value: unknown) => metadata.set(id, value),
      agents: { create: async (input: unknown) => { created.push({ id, input }); return { id: "created" }; } },
    }) },
  } };
  const versions = new Map<string, string>();
  const run = async (action: string, workspaceId: string, team?: TeamInput) => {
    const input = { action, workspaceId, ...(team !== undefined && { team, version: versions.get(workspaceId) }) };
    const data = teamRpc.output.parse(await invoke(teamRpc.input.parse(input), ctx));
    versions.set(workspaceId, data.version);
    return data;
  };
  type TeamInput = typeof team | null;
  await run("read", "one");
  const result = await run("save", "one", team);
  assert.deepEqual(result.profiles.map(p => p.id), ["a", "b"]);
  assert.doesNotMatch(JSON.stringify(result), /Check tests/);
  assert.deepEqual(metadata.get("one"), { "cli-remote.team": team, "cli-remote.approved": fingerprint(team, [lead, member]) });
  assert.equal((await run("read", "two")).team, null);
  await assert.rejects(run("start", "two", team), /Refresh/);
  reviewer.modeId = "bypassPermissions";
  await assert.rejects(run("start", "one", team), /settings changed/);
  await assert.rejects(run("save", "one", null), /settings changed/);
  reviewer.modeId = member.modeId;
  reviewer.systemPrompt = "Different instructions";
  await assert.rejects(run("start", "one", team), /settings changed/);
  assert.equal((await run("read", "one")).reviewRequired, true);
  await assert.rejects(run("start", "one", team), /Review/);
  await run("save", "one", team);
  assert.equal((await run("start", "one", team)).agentId, "created");
  assert.deepEqual(created, [{ id: "one", input: {
    title: lead.name, config: { provider: "cli-remote-cc/first", modeId: "plan", thinkingOptionId: undefined,
      systemPrompt: undefined, options: undefined }, metadata: approved([lead, reviewer]),
  } }]);
  assert.equal((await run("save", "one", null)).team, null);
  await assert.rejects(run("start", "one", team), /Refresh/);
  assert.equal(teamRpc.input.safeParse({ action: "start", workspaceId: "one", team, version: result.version, cwd: "/" }).success, false);
});

test("other Paseo creation paths check the persisted parent even without a member label", async () => {
  let hook!: (input: { request: PluginSessionOpenRequest }, ctx: unknown) => Promise<PluginSessionOpenRequest | undefined>;
  registerTeams({
    handle() {},
    addHook(name: string, run: typeof hook) { if (name === "agent.open.before") hook = run; },
  } as unknown as PluginServerContext, async () => connectionSchema.parse({}));
  const parents = new Map([
    ["lead", { ...request, id: "lead" }],
    ["ordinary", { ...request, id: "ordinary", metadata: {} }],
    ["child", { ...request, id: "child", metadata: {}, labels: { "cli-remote.member": "member" } }],
  ]);
  const ctx = { paseo: {
    config: { get: async () => ({ config: { agentProfiles: await load() } }) },
    agents: { ref: (id: string) => ({ refresh: async () => ({ agent: parents.get(id) }) }) },
  } };
  const open = (parent: string, name?: string, overrides: Partial<PluginSessionOpenRequest> = {}) =>
    hook({ request: { ...request, agentId: "new", metadata: {}, labels: {
      "paseo.parent-agent-id": parent,
      ...(name && { "cli-remote.member": JSON.stringify({ parent, workspaceId: "one", provider: ids.cc, name }) }),
    }, ...overrides } }, ctx);
  assert.equal(await open("ordinary"), undefined);
  await assert.rejects(open("ordinary", member.name), /delegate tool/);
  await assert.rejects(open("lead"), /delegate tool/);
  await assert.rejects(open("lead", "Unknown"), /Role unavailable/);
  await assert.rejects(open("lead", member.name, { workspaceId: "two" }), /delegate tool/);
  await assert.rejects(open("child"), /cannot delegate/);
  await assert.rejects(open(" child ", undefined, { provider: "codex" }), /cannot delegate/);
  await assert.rejects(open("child", member.name, { reason: "resume" }), /cannot delegate/);
  await assert.rejects(open("lead", member.name), /reservation/);
  const child = await open("lead", member.name, { reason: "resume" });
  const alias = { ...launch.mcpServers.paseo, url: "http://localhost:1111/mcp/agents/?alias=true" };
  const internal = { ...alias, url: "http://127.0.0.1:1111/_internal/mcp/agents/?alias=true" };
  for (const session of [child!, (await openTeam(request, load))!]) {
    const result = teamConfig({ ...launch, env: { ...launch.env, ...session.env, PASEO_AGENT_ID: session.agentId },
      mcpServers: { ...launch.mcpServers, alias, internal } });
    assert.equal(result.mcpServers.alias, undefined);
    assert.equal(result.mcpServers.internal, undefined);
    assert.ok(result.mcpServers.fixture);
    assert.equal(Boolean(result.mcpServers.paseo), session.agentId === "lead");
  }
});

test("recovery exposes only attached team members and the selected member's latest answer", async () => {
  const opened = await openTeam({ ...request, reason: "resume" }, load);
  const [tool] = opened!.tools;
  assert.equal(tool.name, "team_status");
  const label = JSON.stringify({ workspaceId: "one", parent: "lead", provider: ids.cc, name: member.name });
  const labels = { "paseo.parent-agent-id": "lead", "cli-remote.member": label, "cli-remote.assignment": "0".repeat(64) };
  const agent = { id: "verified", workspaceId: "one", provider: ids.cc, status: "idle", updatedAt: "now",
    labels, pendingPermissions: [{ input: "private input" }] };
  const entries = [agent, { ...agent, id: "sibling", labels: { ...labels, "paseo.parent-agent-id": "other" } },
    { ...agent, id: "foreign", workspaceId: "two" }, { ...agent, id: "archived", archivedAt: "now" },
    { ...agent, id: "ordinary", labels: {} }, { ...agent, id: "bad", labels: { ...labels, "cli-remote.member": "invalid" } },
  ].map(agent => ({ agent }));
  const fetched: string[] = [];
  let query: unknown;
  const ctx = { agent: { id: "lead", workspaceId: "one", metadata: marker }, paseo: { agents: {
    list: async (input: { filter: unknown }) => { query = input.filter; return { entries, pageInfo: { hasMore: false } }; },
    ref(id: string) {
      fetched.push(id);
      return { timeline: { refetch: async () => ({ entries: [
        { item: { type: "user_message", text: "private instructions" } },
        { item: { type: "assistant_message", text: "review complete" } },
        { item: { type: "reasoning", text: "private thoughts" } },
      ] }) } };
    },
  } } } as unknown as Parameters<typeof tool.execute>[1];
  const run = async (input: object) => (await tool.execute(input, ctx)).structuredContent;
  const result = await run({});
  assert.deepEqual(query, { workspaceId: "one", labels: { "paseo.parent-agent-id": "lead" } });
  assert.deepEqual(result, { members: [{ agentId: "verified", role: member.name, provider: ids.cc,
    status: "idle", pendingPermissions: 1, updatedAt: "now" }], hasMore: false, lastReply: undefined });
  for (const agentId of ["foreign", "sibling", "ordinary", "bad", "archived"])
    await assert.rejects(run({ agentId }), /unavailable/);
  assert.deepEqual(fetched, []);
  const detail = JSON.stringify(await run({ agentId: agent.id }));
  assert.match(detail, /review complete/);
  assert.doesNotMatch(detail, /private/);
  assert.deepEqual(fetched, ["verified"]);
  await assert.rejects(run({ assignment: "1".repeat(64) }), /verify/);
  assert.deepEqual(await run({ assignment: "0".repeat(64) }), result);
  assert.deepEqual(query, { workspaceId: "one", labels: { "paseo.parent-agent-id": "lead",
    "cli-remote.assignment": "0".repeat(64) } });
  await assert.rejects(async () => tool.execute({}, { ...ctx, agent: { ...ctx.agent, id: "other" } }), /lead/);
});

test("a changed permission, model or prompt blocks the original lead on resume and during a live dispatch", async () => {
  for (const change of [{ modeId: "bypassPermissions" }, { model: "other" }, { systemPrompt: "other" }]) {
    const changed = async () => [lead, { ...member, ...change }];
    await assert.rejects(openTeam({ ...request, reason: "resume" }, changed), /profiles changed/);
    let current = load;
    const opened = await openTeam(request, () => current());
    current = changed;
    const tool = opened!.tools.find(t => t.name === "team_prepare")!;
    const result = await tool.execute({ role: member.name, assignment: "a".repeat(64) }, {
      agent: { id: "lead", workspaceId: "one" },
    } as Parameters<typeof tool.execute>[1]);
    assert.equal(result.isError, true);
    assert.match(result.text!, /profiles changed/);
  }
});
