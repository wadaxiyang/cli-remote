import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexBinary } from "../src/distribution/runtime";

export function checkSchema(dir: string) {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
  const methods = new Set(read("ClientRequest").oneOf.flatMap((r: any) => r.properties?.method?.enum ?? []));
  for (const method of ["initialize", "environment/add", "environment/info", "account/read", "account/rateLimits/read",
    "thread/list", "thread/start", "thread/resume", "turn/start"]) {
    if (!methods.has(method)) throw new Error("Codex missing RPC " + method);
  }
  const fields = {
    ItemGuardianApprovalReviewStartedNotification: ["threadId", "turnId", "reviewId", "review"],
    ItemGuardianApprovalReviewCompletedNotification: ["threadId", "turnId", "reviewId", "review"],
    EnvironmentAddParams: ["environmentId", "execServerUrl", "authBearerToken"],
    EnvironmentInfoParams: ["environmentId"], EnvironmentInfoResponse: ["cwd"],
    ThreadListParams: ["includedThreadIds", "archived", "cwd", "modelProviders"], ThreadListResponse: ["data"],
    ThreadStartParams: ["environments", "config", "cwd", "developerInstructions"],
    ThreadResumeParams: ["threadId", "config", "cwd", "developerInstructions"],
    TurnStartParams: ["environments", "threadId", "additionalContext"],
    GetAccountRateLimitsResponse: ["rateLimits"], GetAccountResponse: ["account"],
  };
  for (const [name, properties] of Object.entries(fields)) {
    const schema = read("v2/" + name);
    for (const key of properties) {
      if (!schema.properties?.[key]) throw new Error("Codex missing field " + name + "." + key);
    }
    if (properties.includes("environments")) {
      const env = schema.definitions?.TurnEnvironmentParams?.properties;
      if (!env?.cwd || !env.environmentId) throw new Error("Codex environment shape changed in " + name);
    }
  }
}

export function codexSchema() {
  const dir = mkdtempSync(join(tmpdir(), "cli-schema-"));
  try {
    const run = (...args: string[]) => execFileSync(codexBinary(), args, {
      cwd: dir, env: { HOME: dir, CODEX_HOME: dir, PATH: process.env.PATH }, encoding: "utf8", timeout: 20000,
    });
    run("app-server", "generate-json-schema", "--experimental", "--out", dir);
    checkSchema(dir);
    const help = run("exec-server", "--help");
    for (const flag of ["--listen", "--ws-auth", "capability-token", "--ws-token-file"]) {
      if (!help.includes(flag)) throw new Error("Codex exec-server missing " + flag);
    }
    console.log("Codex App Server schema and Exec Server flags passed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (import.meta.main) codexSchema();
