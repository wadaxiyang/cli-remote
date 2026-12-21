import { expect, test } from "bun:test";
import { isDelegationTool, readPolicy, restrictedTools } from "../src/session-policy";

test("external MCP delegation names include forwarded and mixed-case tools but not unrelated project tools", () => {
  for (const name of ["spawn_agent", "createAgent", "launch-sub-agent", "mcp__alias__delegate", "team_prepare",
    "vendor:TeamCreate", "send_agent_prompt", "agent", "Task", "followup_task"])
    expect(isDelegationTool(name)).toBeTrue();
  for (const name of ["search_agent_docs", "get_task", "send_message", "identify", "create_issue"])
    expect(isDelegationTool(name)).toBeFalse();
});

const delegation = {
  server: "paseo", tool: "create_agent", taskField: "initialPrompt",
  choices: [{ role: "Review", args: { workspaceId: "w", provider: "cli-remote-cc/model", settings: { modeId: "plan" } } }],
};
const task = { role: "Review", task: "inspect" };

test("only declared tasks reach the upstream MCP with immutable scope and mode", () => {
  const lead = restrictedTools(delegation);
  expect(lead.list.map(t => t.name)).toEqual(["delegate"]);
  expect(lead.resolve("delegate", task)).toEqual({
    name: "create_agent", arguments: { ...delegation.choices[0]!.args, initialPrompt: "inspect" },
  });
  for (const arg of [{ role: "Other" }, { task: " " }, { workspaceId: "other" }, { settings: {} },
    { detached: true }, { provider: "local" }, { background: true }, { labels: {} }]) {
    expect(lead.resolve("delegate", { ...task, ...arg })).toBeUndefined();
  }
  for (const method of ["create_agent", "send_agent_prompt", "create_workspace", "authenticate"])
    expect(lead.resolve(method, task)).toBeUndefined();
});

test("a member cannot delegate even with direct calls and no prior discovery", () => {
  const child = restrictedTools({ ...delegation, choices: [] });
  expect(child.resolve("delegate", task)).toBeUndefined();
  expect(child.resolve("create_agent", task)).toBeUndefined();
  expect(child.list).toEqual([]);
  expect(readPolicy(undefined)).toBeUndefined();
  expect(() => readPolicy('{"instructions":"sensitive"')).toThrow("invalid ACP session policy");
});

const recoverable = { ...delegation, recovery: { tool: "team_status", label: "assignment" } };

test("preflight is scoped by the worker, a recreated bridge reuses the existing assignment", async () => {
  const first = restrictedTools(recoverable);
  expect(first.list.map(t => t.name)).toEqual(["delegate", "team_status"]);
  expect(first.resolve("team_status", { agentId: "a" })).toEqual({ name: "team_status", arguments: { agentId: "a" } });
  for (const extra of [{ assignment: "abc" }, { workspaceId: "other" }, { labels: {} }])
    expect(first.resolve("team_status", extra)).toBeUndefined();
  expect(restrictedTools({ ...recoverable, choices: [] }).resolve("team_status", {})).toBeUndefined();
  const records = new Map<string, { agentId: string; status: string }>();
  let created = 0;
  const invoke = async (call: { name: string; arguments: Record<string, unknown> }) => {
    if (call.name === "team_status") {
      const record = records.get(String(call.arguments.assignment));
      return { content: [], structuredContent: { members: record ? [record] : [] } };
    }
    const labels = call.arguments.labels as Record<string, string>;
    expect(labels.assignment).toMatch(/^[a-f0-9]{64}$/);
    expect(call.arguments.initialPrompt).toBe("inspect");
    const agentId = "a" + ++created;
    records.set(labels.assignment, { agentId, status: "running" });
    throw new Error("receipt lost");
  };
  const call = first.resolve("delegate", task)!;
  const lost = first.dispatch(call, invoke);
  await expect(first.dispatch(call, invoke)).rejects.toThrow("in progress");
  await expect(lost).rejects.toThrow("receipt lost");
  const resumed = restrictedTools(recoverable);
  const result = await resumed.dispatch(resumed.resolve("delegate", { ...task, task: " inspect " })!, invoke);
  expect(result.structuredContent).toEqual({ agentId: "a1", status: "running", reused: true });
  expect(created).toBe(1);
});

test("an unavailable or malformed assignment history cannot trigger a second create", async () => {
  const tools = restrictedTools(recoverable);
  for (const response of [{ isError: true, structuredContent: { members: [] } }, { structuredContent: {} }]) {
    const calls: string[] = [];
    await expect(tools.dispatch(tools.resolve("delegate", task)!, async call => {
      calls.push(call.name);
      return { content: [], ...response };
    })).rejects.toThrow("history");
    expect(calls).toEqual(["team_status"]);
  }
});

test("stable team IDs, explicit reruns and worker-only reservation headers", async () => {
  const tools = restrictedTools({ ...recoverable, recovery: { ...recoverable.recovery, prepare: "prepare" } });
  const resolve = (extra: Record<string, string>) => tools.resolve("delegate", { ...task, ...extra });
  const first = resolve({ taskId: "impl" })!;
  expect(first.assignment).toBe(resolve({ taskId: "impl", task: "different wording" })!.assignment);
  expect(first.assignment).not.toBe(resolve({ taskId: "impl", retryOf: "prior" })!.assignment);
  expect(resolve({ assignment: "forged" })).toBeUndefined();
  expect(tools.resolve("prepare", {})).toBeUndefined();
  expect(tools.list.map(t => t.name)).toEqual(["delegate", "team_status"]);
  const calls: string[] = [];
  const response = await tools.dispatch(first, async call => {
    calls.push(call.name);
    if (call.name === "prepare") {
      expect(call.arguments).toEqual({ role: "Review", assignment: first.assignment });
      return { content: [], structuredContent: { members: [], labels: { ticket: "granted" } } };
    }
    expect(call.arguments.labels).toEqual({ ticket: "granted", assignment: first.assignment });
    expect(call.arguments.taskId).toBeUndefined();
    return { content: [], structuredContent: { agentId: "one" } };
  });
  expect(response.structuredContent).toEqual({ agentId: "one" });
  expect(calls).toEqual(["prepare", "create_agent"]);
  await expect(tools.dispatch(first, async () => ({ content: [], structuredContent: { members: [] } }))).rejects.toThrow("reservation");
  const refused = await tools.dispatch(first, async () => ({ isError: true, content: [] }));
  expect("isError" in refused && refused.isError).toBeTrue();
});
