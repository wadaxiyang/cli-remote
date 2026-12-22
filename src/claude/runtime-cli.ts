import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ask } from "../daemon";
import { atomicWrite, centerRoot, mkdir } from "../distribution/files";
import { locked } from "../distribution/worker-download";
import { machine } from "../machine";
import { current } from "../managed/selection";
import { home } from "../platform";
import { auditSettings, policies } from "./audit";
import { checkEgress } from "./egress";
import { launcherStatus } from "../distribution/claude-launcher";
import { embeddedHash, installLauncher } from "./launcher";
import { configPath, defaultLauncher, directoryId, linuxConfig, marker, pinIsolation, readConfig,
  resolveConfig, verifyNamespace, type LinuxConfig } from "./runtime";

export const runtimeHelp = `Usage: cli-remote runtime install cc [--system [--apparmor]]
       cli-remote runtime init cc [--system-version X.Y.Z] [--launcher /path] [--privacy selective|standard|strict] [--rebind]
       cli-remote runtime status cc [--json]
       cli-remote runtime check cc [--json] [--network [--ip-url https://host/path --expect-ip IP]]
       cli-remote runtime disable cc --yes
Center only. --system invokes sudo. --rebind trusts a restored directory with its original ID.
Network probes are opt-in. An echo service cannot verify Claude's route.`;

const path = configPath(home), backup = path + ".disabled";
const exists = (file: string) => !!lstatSync(file, { throwIfNoEntry: false });
const daemon = () => ask<{ ccRuntime?: string; ccStartupFailure?: string; instances: unknown[]; queries: number; closing: number; reloadPending: boolean }>(
  { status: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") throw new Error("Cannot determine daemon status");
  });

function options(args: string[]) {
  const { values, positionals } = parseArgs({ args, options: {
    "system-version": { type: "string" }, launcher: { type: "string" }, privacy: { type: "string" },
    rebind: { type: "boolean" }, system: { type: "boolean" }, apparmor: { type: "boolean" },
    json: { type: "boolean" }, network: { type: "boolean" }, "ip-url": { type: "string" },
    "expect-ip": { type: "string" }, yes: { type: "boolean" },
  }, allowPositionals: true });
  const allowed: Record<string, string[]> = {
    install: ["system", "apparmor"], init: ["system-version", "launcher", "privacy", "rebind"],
    status: ["json"], check: ["json", "network", "ip-url", "expect-ip"], disable: ["yes"],
  };
  const [action, backend] = positionals;
  if (!Object.hasOwn(allowed, action) || backend !== "cc" || positionals.length !== 2 ||
      Object.keys(values).some(key => !allowed[action].includes(key)) || values.apparmor && !values.system ||
      action === "disable" && !values.yes || values.privacy !== undefined && !policies.some(p => p === values.privacy) ||
      values["system-version"] !== undefined && !/^\d+\.\d+\.\d+$/.test(values["system-version"]) ||
      (values["ip-url"] !== undefined || values["expect-ip"] !== undefined) &&
      !(values.network && values["ip-url"] && values["expect-ip"])) throw new Error(runtimeHelp);
  return { action, values };
}

type Options = ReturnType<typeof options>["values"];
async function initialize(values: Options) {
  const active = linuxConfig();
  const previous = active ?? (exists(backup) ? readConfig(backup) : undefined);
  if (active && exists(backup)) throw new Error("Conflicting runtime configurations");
  if (values.rebind && !previous?.identity) throw new Error("Restore requires an existing persistent identity");
  const systemVersion = values["system-version"] ?? previous?.systemVersion;
  if (!current("cc") && !systemVersion) throw new Error("Install managed Claude or pin --system-version X.Y.Z");
  const privacy = policies.find(p => p === values.privacy) ?? previous?.privacy ?? "selective";
  let launcher = values.launcher ?? previous?.launcher;
  if (!launcher || !values.launcher && launcher.startsWith(join(centerRoot, "launchers") + "/")) {
    launcher = exists(defaultLauncher) ? defaultLauncher : await installLauncher(false, false);
  }
  const cfg: LinuxConfig = { provider: "linux", home: join(centerRoot, "claude-linux"), ...previous, systemVersion, launcher, privacy };
  const root = join(cfg.home, ".claude"), idFile = join(cfg.home, ".runtime-id");
  const created: string[] = [];
  let addedId = false, saved = false;
  try {
    if (!previous) {
      for (const dir of [cfg.home, root, ...["projects", "sessions", "backups"].map(name => join(root, name))]) {
        mkdirSync(dir, { mode: 0o700 });
        created.push(dir);
      }
    }
    if (cfg.identity) {
      const directory = directoryId(cfg);
      if (cfg.identity.directory !== directory && !values.rebind) throw new Error("Directory changed. Verify the restore before --rebind");
      cfg.identity.directory = directory;
    } else {
      // Validate all paths before writing. Preserve the legacy scope on migration.
      const legacy = resolveConfig(home, cfg);
      cfg.identity = { id: previous ? legacy.id : randomBytes(32).toString("hex"), directory: directoryId(cfg) };
      writeFileSync(idFile, cfg.identity.id + "\n", { flag: "wx", mode: 0o600 });
      addedId = true;
    }
    await verifyNamespace(resolveConfig(home, cfg));
    const json = JSON.stringify(cfg) + "\n";
    if (Buffer.byteLength(json) > 4096) throw new Error("Runtime configuration too large");
    atomicWrite(path, json);
    saved = true;
    pinIsolation();
    if (!active && previous) rmSync(backup);
    console.log("Claude Linux runtime configured (" + privacy + "). Run cli-remote runtime check cc after daemon startup.");
  } finally {
    if (!saved) {
      if (addedId) rmSync(idFile, { force: true });
      for (const dir of created.reverse()) {
        try { rmdirSync(dir); } catch { /* Never remove data that appeared during the probe. */ }
      }
    }
  }
}

async function report(check: boolean, values: Options) {
  const service = await daemon();
  let cfg;
  try { cfg = linuxConfig(); }
  catch (error) {
    if (!values.json) throw error;
    console.log(JSON.stringify({ ok: false, configuration: "invalid" }));
    process.exitCode = 1;
    return;
  }
  const findings = cfg ? auditSettings(join(cfg.home, ".claude"), cfg.privacy) : [];
  let runtime, namespace = "unchecked", version = "unchecked";
  if (cfg) {
    try { runtime = resolveConfig(home, cfg); } catch { /* report below without private diagnostics */ }
  }
  const launcher = cfg ? await launcherStatus(cfg, embeddedHash()) : undefined;
  const aligned = !launcher || !["outdated", "unsafe", "missing"].includes(launcher);
  const ready = !!runtime && service?.ccRuntime === runtime.id;
  if (check && runtime && aligned) {
    namespace = await verifyNamespace(runtime).then(() => "verified", () => "failed");
    if (ready && namespace === "verified") {
      const result = await ask({ versions: "cc" }, centerRoot, 10000).catch(() => undefined);
      version = result?.cc?.version === runtime.version ? "verified" : "failed";
    }
  }
  const network = values.network ? await checkEgress(values["ip-url"], values["expect-ip"]) : undefined;
  const ok = aligned && (check
    ? ready && namespace === "verified" && version === "verified" && (network?.ok ?? true)
    : !cfg || (!!runtime && (!service || ready)));
  const data = { ok, launcher, provider: cfg ? "linux" : "disabled", privacy: cfg?.privacy, selected: runtime?.version,
    identity: cfg && (cfg.identity ? "persistent" : "legacy"), configuration: !cfg ? "disabled" : runtime ? "valid" : "invalid",
    daemon: !service ? "offline" : !cfg ? "running" : ready ? "ready" : "unverified",
    startupFailure: service?.ccStartupFailure, namespace, version, findings, network };
  if (values.json) console.log(JSON.stringify(data));
  else {
    for (const [key, value] of Object.entries(data)) if (typeof value === "string") console.log(key, value);
    for (const finding of findings) console.log(finding.severity, finding.source, finding.category);
    if (network) {
      for (const t of network.tls) console.log(t.host, t.reachable ? "reachable" : "failed");
      console.log("IP echo", network.echo, "(Claude egress unverified, check router rules)");
    }
    if (!aligned) console.error("Run cli-remote update to verify and repair the Claude Linux launcher.");
    else if (!ok) console.error("Check the directory binding, settings, launcher, daemon and pinned version.");
  }
  if (!ok) process.exitCode = 1;
}

export async function runtimeCommand(args: string[]) {
  if (args.includes("--help") || args.includes("-h")) return console.log(runtimeHelp);
  if (machine()?.role !== "center") throw new Error("Run runtime commands on the initialized center");
  const { action, values } = options(args);
  if (action === "status" || action === "check") return report(action === "check", values);
  mkdir(centerRoot);
  await locked(join(centerRoot, "runtime-cc"), async () => {
    const service = await daemon();
    if (service && (service.instances.length || service.queries || service.closing || service.reloadPending)) {
      throw new Error("Daemon busy. Wait for idle before changing the runtime");
    }
    if (action === "install") {
      const installed = await installLauncher(!!values.system, !!values.apparmor);
      console.log("Installed Claude launcher", installed);
      if (installed !== defaultLauncher && linuxConfig()?.launcher !== installed) return;
    } else if (action === "disable") {
      if (!linuxConfig() || exists(backup)) throw new Error("Expected one active Linux runtime");
      renameSync(path, backup);
      rmSync(marker(home), { force: true });
      console.log("Isolation disabled. Default Claude login will be used. Private state retained.");
    } else await initialize(values);
    if (service) {
      const result = await ask({ reload: true }).catch(() => undefined);
      if (!result?.ok) throw new Error("Changes saved. Restart cli-remoted manually");
      console.log("Daemon reload requested");
    }
  });
}
