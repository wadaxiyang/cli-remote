export const backends = ["cc", "codex", "grok", "dsh"] as const;
export type Backend = typeof backends[number];
export const backendNames = { cc: "Claude Code", codex: "Codex", grok: "Grok Build", dsh: "DeepSeek Harness" };
