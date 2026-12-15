// Mock vendor executables installed under the fake center’s .local/bin.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.env.HOME!;
if (process.argv[2] === "agent") {
  if (process.argv.slice(2).join(" ") !== "agent --no-leader stdio" || process.env.SSH_AUTH_SOCK ||
      !process.cwd().startsWith(join(root, ".cli-remote/grok-catalog-"))) process.exit(1);
  appendFileSync(join(root, "catalog-calls"), "1");
  const config = (model: string) => [
    { id: "model", name: "Model", type: "select", category: "model", currentValue: model,
      options: ["default", "first", "rejected", "second"].map(value => ({ value, name: value, _meta: { secret: "private-model" } })) },
    { id: "reasoning_effort", name: "Effort", type: "select", category: "thought_level",
      currentValue: model === "first" ? "high" : "low", options: [{ value: model === "first" ? "high" : "low", name: "Level" }] },
    { id: "private-option", name: "Other", type: "select", currentValue: "x", options: [{ value: "x", name: "private" }] },
  ];
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    const reply = (result: object) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") {
      reply({ protocolVersion: 1, _meta: { currentWorkingDirectory: process.cwd() },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true },
          _meta: { "x.ai/hooks": { blockingEvents: ["pre_tool_use"], decisions: ["deny"] } } } });
    } else if (method === "session/new") {
      if (params.cwd !== process.cwd() || params.mcpServers.length || params._meta.yoloMode || params._meta.agentProfile.agentsMd) process.exit(1);
      await Bun.sleep(120);
      reply({ sessionId: "private-id", configOptions: config("first") });
    } else if (method === "session/set_config_option" && params.configId === "model") {
      if (params.value === "rejected") console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "private-error" } }));
      else reply({ configOptions: config(params.value) });
    } else process.exit(1);
  }
  process.exit(0);
}
if (process.argv[2] === "--profile") {
  const patch = Bun.YAML.parse(await Bun.file(process.argv[5]).text()) as any[];
  if (process.argv.slice(2, 5).join(" ") !== "--profile acp --patch" ||
      !["acp", "acp-app-startup"].every(id => patch.some(row => row.id === id && row.disabled))) process.exit(1);
  const { name, config } = patch.find(row => row.insert).insert[0];
  const plugin = await import(name);
  if (plugin.inject[0] !== "deepseekAccount" || !config.version) process.exit(1);
  await plugin.apply({ deepseekAccount: { getBalance: async () => {
    appendFileSync(join(root, "wallet-calls"), "1");
    if (existsSync(join(root, "signed-out"))) return null;
    return { status: "ready", value: [{ currency: "CNY", balance: "10.129", accountId: "private-id" }],
      bonusWallets: [{ currency: "CNY", balance: "5e-3" }], token: "private-token" };
  } } }, config);
  throw new Error("balance plugin did not exit");
}

const reset = "2099-01-02T00:00:00.000Z";
for await (const line of console) {
  const { id, method, type, request, request_id } = JSON.parse(line);
  const weekly = existsSync(join(root, "weekly"));
  const action = method ?? request?.subtype;
  appendFileSync(join(root, "calls"), [process.ppid, action ?? type, request?.skip_behaviors, process.env.SSH_AUTH_SOCK].join(" ") + "\n");
  if (action === "initialized") continue;
  if (action === "account/rateLimits/read") {
    await Bun.sleep(120);
    if (existsSync(join(root, "fail"))) {
      console.log(JSON.stringify({ id, error: { message: "private-account-error" } }));
      continue;
    }
    const week = { usedPercent: 100, windowDurationMins: 10080, resetsAt: null };
    const rateLimits = { limitId: "codex", planType: "pro", ...(weekly ? { primary: week } : {
      primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: Date.parse(reset) / 1000 },
      secondary: week }) };
    console.log(JSON.stringify({ method: "account/rateLimits/updated", params: {} }));
    console.log(JSON.stringify({ id, result: { accountId: "private-account", rateLimits,
      rateLimitsByLimitId: weekly ? null : { codex: rateLimits, spark: { primary: { usedPercent: 0 } } } } }));
  } else if (type === "control_request") {
    const response = action === "get_usage" ? {
      subscription_type: "max", rate_limits_available: true, behaviors: "private-history",
      rate_limits: { five_hour: weekly ? null : { utilization: 20, utilization_precise: 20.2, resets_at: reset },
        seven_day: { utilization: 80, resets_at: reset },
        model_scoped: weekly ? [] : [{ display_name: "Opus", utilization: 100, utilization_precise: 99.9, resets_at: reset }] },
    } : {};
    console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id, response } }));
  } else if (action === "initialize") console.log(JSON.stringify({ id, result: {} }));
  else process.exit(2);
}
