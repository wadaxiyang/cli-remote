import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { backends, type Backend } from "../backends";
import { ask } from "../daemon";
import { machine } from "../machine";
import { externalConfigured } from "../claude/runtime";
import { home } from "../platform";
import { versionService, workerCodex, type Version } from "../compatibility";
import { mkdir } from "../distribution/files";
import { locked } from "../distribution/worker-download";
import { activate, install, probe } from "./install";
import { command, current, previous, store } from "./paths";
import { cached, recommended } from "./catalog";

const usage = "cli-remote cli list | check [backend] | install <backend> | update <backend|--all> | rollback <backend>";

export function plan(backend: Backend, info: Version, version: string) {
  const installed = info.publicVersion ?? info.version;
  const updateAvailable = !!installed && Bun.semver.order(installed, version) < 0;
  const mismatch = backend === "codex" && installed !== workerCodex;
  return { backend, installed: info.version, publicVersion: info.publicVersion, recommended: version, updateAvailable,
    action: info.missing ? "missing" : !installed ? "unknown" : updateAvailable ? "update" : mismatch ? "align" :
      installed === version ? "current" : "newer" };
}

async function confirm(prompt: string, yes: boolean) {
  if (yes) return true;
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("use --yes to confirm non-interactively");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^(y|yes)$/i.test((await rl.question(prompt + " [y/N] ")).trim()); }
  finally { rl.close(); }
}

async function rollback(backend: Backend, yes: boolean) {
  const version = previous(backend);
  if (!version) throw new Error("no previous installation");
  if (version === "system") {
    const path = Bun.which(command(backend), { PATH: join(home, ".local/bin") + ":" + process.env.PATH });
    if (!path) throw new Error("no system CLI available for rollback");
    if (backend === "codex") await probe(backend, path, workerCodex);
  } else {
    await probe(backend, join(store(backend), version, "bin", command(backend)), version);
  }
  if (await confirm("Switch " + backend + " to " + version + "?", yes)) {
    activate(backend, version);
    console.log(backend, "selected", version);
  }
}

export async function manage(args: string[]) {
  const op = args.shift();
  if (op === "--help" || op === "-h") return console.log(usage);
  if (machine()?.role !== "center") throw new Error("CLI management runs on the center only");
  let yes = false, json = false, from: string | undefined, name: Backend | "--all" | undefined;
  const read = op === "check" || op === "list";
  while (args.length) {
    const arg = args.shift()!;
    if (!read && !yes && arg === "--yes") yes = true;
    else if (read && !json && arg === "--json") json = true;
    else if (!from && op !== "list" && op !== "rollback" && arg === "--from" && args[0] && !args[0].startsWith("-")) from = args.shift();
    else if (!name && op === "update" && arg === "--all") name = arg;
    else if (!name && op !== "list" && (backends.some(b => b === arg) || arg === "claude")) name = arg === "claude" ? "cc" : arg as Backend;
    else throw new Error(usage);
  }
  if (!read && (!name || !["install", "update", "rollback"].includes(op ?? ""))) throw new Error(usage);
  const rows = [];
  const local = versionService();
  for (const backend of name && name !== "--all" ? [name] : backends) {
    const dir = store(backend);
    const run = async () => {
      const external = backend === "cc" && externalConfigured();
      if (external && !read) {
        if (name === "--all") return console.log("cc external, skipped");
        throw new Error("Claude is managed externally by cac");
      }
      if (op === "rollback") return rollback(backend, yes);
      const versions = await ask<Partial<Record<Backend, Version>>>({ versions: backend }, undefined, 12000).catch(() => undefined);
      const info = versions?.[backend] ?? await local(backend);
      if (op === "update" && info.missing) {
        if (name === "--all") return console.log(backend, "not installed, skipped");
        throw new Error("not installed. Run cli-remote cli install " + backend);
      }
      const managed = current(backend);
      const spec = op === "list" ? undefined : await recommended(backend, from);
      const row = { ...plan(backend, info, spec?.version ?? cached(backend)), source: external ? "cac" : managed ? "managed" : "system" };
      rows.push(row);
      if (!json) console.log(backend, row.source, info.version ?? "-", "recommended", row.recommended, row.action);
      if (read || !spec) return;
      if (row.action === "newer" || row.action === "align" || row.action === "unknown") {
        if (op !== "install" || name === "--all") {
          if (row.action === "newer") return;
          throw new Error("explicit selection required. Run cli-remote cli install " + backend);
        }
      }
      if (op === "update" && row.action === "current") return;
      const prompt = "Use managed " + backend + " " + spec.version + " for new sessions? System installation stays unchanged.";
      if (!await confirm(prompt, yes)) return;
      await install(spec, from);
      await import("../cleanup").then(m => m.cleanup(["--apply"], backend)).catch(() => console.error("Run cli-remote cleanup to inspect old versions"));
      console.log(backend, "selected", spec.version);
    };
    try {
      if (op === "list") await run();
      else {
        mkdir(dir);
        await locked(join(dir, "selection"), run);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "operation failed";
      if (json) rows.push({ backend, error: message });
      else console.error(backend + ":", message);
      process.exitCode = 1;
    }
  }
  if (json) console.log(JSON.stringify(rows));
}
