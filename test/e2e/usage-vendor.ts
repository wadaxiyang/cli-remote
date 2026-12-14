// Installed under the fake center's .local/bin as both vendor executables.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.env.HOME!;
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
export {};
