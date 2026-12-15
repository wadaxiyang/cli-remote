export const backends = ["cc", "codex", "grok", "dsh"] as const;
export type Backend = typeof backends[number];
