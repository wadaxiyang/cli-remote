import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseVersion } from "../compatibility";
import { dshReport } from "../usage/report";

// Run inside the installed DSH runtime, where the Web account service owns
// login storage, authentication and the wallet API. No model or Web server.
const plugin = `
import { writeFileSync } from "node:fs";
export const inject = ["deepseekAccount"];
export async function apply(ctx, config) {
  try {
    const result = await ctx.deepseekAccount.getBalance({
      version: config.version,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    });
    const wallet = ({ currency, balance }) => ({ currency, balance });
    const output = result === null ? null : result.status === "ready"
      ? { status: "ready", value: result.value.map(wallet), bonusWallets: result.bonusWallets.map(wallet) }
      : { status: "failed" };
    writeFileSync(1, JSON.stringify(output));
    process.exit(0);
  } catch { process.exit(1); }
}
`;

export async function dshBalance(binary: string, dir: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const cwd = mkdtempSync(join(dir, "balance-"));
  const run = (args: string[]) => promisify(execFile)(binary, args, { cwd, env, signal, maxBuffer: 64 * 1024 });
  try {
    const version = parseVersion((await run(["--version"])).stdout);
    if (!version) throw new Error("DSH version unavailable");
    const name = join(cwd, "balance.mjs"), patch = join(cwd, "balance.yml");
    writeFileSync(name, plugin, { mode: 0o600 });
    writeFileSync(patch, Bun.YAML.stringify([
      { id: "acp", disabled: true },
      { id: "acp-app-startup", disabled: true },
      { insert: [{ id: "cli-remote-balance", name, config: { version } }] },
    ], null, 2), { mode: 0o600 });
    const { stdout } = await run(["--profile", "acp", "--patch", patch]);
    return dshReport(JSON.parse(stdout));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
