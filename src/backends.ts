export const meteredBackends = ["cc", "codex", "grok"] as const;
export const backends = [...meteredBackends, "dsh"] as const;
export type Backend = typeof backends[number];
