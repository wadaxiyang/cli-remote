import { PROTOCOL_VERSION, type InitializeResponse } from "@agentclientprotocol/sdk";

export function requireGrok(init: InitializeResponse, cwd: string) {
  const hooks = init.agentCapabilities?._meta?.["x.ai/hooks"] as { blockingEvents?: string[]; decisions?: string[] } | undefined;
  if (init.protocolVersion !== PROTOCOL_VERSION || !init.agentCapabilities?.loadSession || !init.agentCapabilities.mcpCapabilities?.http ||
      !hooks?.blockingEvents?.includes("pre_tool_use") || !hooks.decisions?.includes("deny") ||
      init._meta?.currentWorkingDirectory !== cwd) {
    throw new Error("Grok requires compatible ACP, session/load, HTTP MCP, blocking PreToolUse hooks and an isolated center workspace");
  }
}

export function grokProfile(instructions: string, autoMode: boolean) {
  return {
    autoMode, yoloMode: false,
    "x.ai/hooks": { PreToolUse: [{ hookCallbackIds: ["cli-remote"] }] },
    agentProfile: { name: "cli-remote", description: instructions, injectDefaultTools: false,
      discoverSkills: false, inheritSkills: false, agentsMd: false,
      toolConfig: { tools: [{ id: "GrokBuild:search_tool" }, { id: "GrokBuild:use_tool" }] } },
  };
}
