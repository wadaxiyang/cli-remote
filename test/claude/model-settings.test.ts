import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelSettings, scopeSchema } from "../../src/claude/model-settings";

test("Claude resolves worker preferences through the SDK and sends only model settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "worker-preferences-"));
  const dir = join(root, ".claude");
  try {
    mkdirSync(dir);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      model: "sonnet", effortLevel: "high", availableModels: ["opus", "sonnet"],
      permissions: { defaultMode: "plan", allow: ["Bash(private-value)"] },
      modelSettings: { sonnet: { effortLevel: "low", autoCompactWindow: 50000 } },
      env: { ANTHROPIC_API_KEY: "private-value" },
      apiKeyHelper: "private-value", extraKnownMarketplaces: {},
    }));
    writeFileSync(join(dir, "settings.local.json"), JSON.stringify({ model: "opus", effortLevel: "medium" }));
    const settings = await modelSettings(root);
    expect(settings).toEqual({
      model: "opus", effortLevel: "medium", availableModels: ["opus", "sonnet"],
      permissions: { defaultMode: "plan" }, modelSettings: { sonnet: { effortLevel: "low" } },
    });
    const project = "a".repeat(64);
    expect(scopeSchema.parse({ project, cwd: "private-value", settings: {
      ...settings, hooks: { SessionStart: "private-value" }, env: { ANTHROPIC_AUTH_TOKEN: "private-value" },
    } })).toEqual({ project, settings });
    expect(scopeSchema.safeParse({ project: "../worker", settings }).success).toBeFalse();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
