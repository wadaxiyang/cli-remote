import { expect, test } from "bun:test";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
// Exercise the patched upstream helpers that both ACP protocol versions use.
import { buildModelConfigOption } from "../../node_modules/@agentclientprotocol/claude-agent-acp/dist/session-model.js";
import { buildEffortConfigOption, toSdkEffortLevel, withEffortInEffect } from "../../node_modules/@agentclientprotocol/claude-agent-acp/dist/session-effort.js";

const model: ModelInfo = {
  value: "opus", displayName: "Opus", resolvedModel: "claude-opus-4-6", description: "",
  supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"],
};

test("Default model uses the SDK resolution even with a different current model", () => {
  const state = {
    currentModelId: "other",
    availableModels: [{ modelId: "default", name: "Default" }, { modelId: "other", name: "Other" }],
  };
  const alias = { value: "default", displayName: "Default", description: "" };
  const option = (resolvedModel?: string) => buildModelConfigOption(state, [{ ...alias, resolvedModel }, model], false);
  for (const [id, name] of [[model.resolvedModel, "Default (Opus 4.6)"], [undefined, "Default"],
    ["exact-id", "Default (exact-id)"]]) {
    expect(option(id)).toMatchObject({ currentValue: "other", options: [
      { value: "default", name }, { value: "other", name: "Other" },
    ] });
  }
});

test("Default effort tracks applied levels without pinning or guessing", async () => {
  const initial = buildEffortConfigOption([model], "opus", undefined, false)!;
  const query = (effort: string) => ({ getSettings: async () => ({ applied: { effort } }) });
  const high = await withEffortInEffect(query("high"), [initial]);
  const check = (options: typeof high, name: string) => {
    const [option] = options;
    if (option.type !== "select") throw new Error("missing effort picker");
    expect(option.currentValue).toBe("default");
    expect(option.options[0]).toEqual({ value: "default", name });
  };
  check(high, "Default (High)");
  check(await withEffortInEffect(query("medium"), high), "Default (Medium)");
  check(await withEffortInEffect(query("unknown"), high), "Default");
  check(await withEffortInEffect({ getSettings: async () => { throw new Error(); } }, high), "Default");
  expect(toSdkEffortLevel("default")).toBeNull();
  const explicit = buildEffortConfigOption([model], "opus", "low", false)!;
  expect((await withEffortInEffect(query("high"), [explicit]))[0]).toMatchObject({ currentValue: "high" });
});
