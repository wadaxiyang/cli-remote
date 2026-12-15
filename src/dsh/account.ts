import { PROTOCOL_VERSION, type InitializeResponse, type SessionConfigOption } from "@agentclientprotocol/sdk";

export function requireDsh(init: InitializeResponse) {
  const caps = init.agentCapabilities;
  if (init.protocolVersion !== PROTOCOL_VERSION || !caps?.mcpCapabilities?.http ||
      !caps.sessionCapabilities || !("resume" in caps.sessionCapabilities)) {
    throw new Error("DSH requires compatible ACP, session/resume and HTTP MCP");
  }
}

// DSH encodes the provider and model together. Never offer API-key routes or
// accept a provider change via a direct ACP request bypassing the picker.
export function accountModel(value: unknown) {
  if (typeof value !== "string") return false;
  try {
    const pair = JSON.parse(value);
    return Array.isArray(pair) && pair.length === 2 && pair[0] === "deepseek-account" &&
      typeof pair[1] === "string" && pair[1].length > 0;
  } catch { return false; }
}

export function accountOptions(config: SessionConfigOption[] = []) {
  const model = config.find(o => o.id === "model");
  if (model?.type !== "select" || !accountModel(model.currentValue)) throw new Error("DSH account model required");
  const options = model.options.flatMap(o => "group" in o ? o.options : [o]).filter(o => accountModel(o.value));
  if (!options.some(o => o.value === model.currentValue)) throw new Error("DSH account model unavailable");
  return [{ ...model, options }, ...config.filter(o => o.id === "reasoning_effort")];
}
