import { linkState } from "../connections";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkVersion, parseVersion } from "../compatibility";
import { channel, type Reattachment } from "../channel";
import { home, nodeId } from "../platform";
import { bindingFor, scopeDir } from "./runtime";
import { lockScript, sessionArgs } from "./writer";
import { proxy } from "./proxy";
import { localTranscript } from "./sessions";
import type { ToolStash } from "./tools";
import { agentPath, centerGuard, quote, REMOTE_PATH } from "../wire";
import { rsh } from "../ssh";

export { quote, REMOTE_PATH, rsh };

export const hostDir = (cwd: string) => `.cli-remote/ws/${nodeId()}${cwd.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1")}`;
const external = '[ -e "$HOME/.config/cli-remote/claude-runtime.json" ] || [ -L "$HOME/.config/cli-remote/claude-runtime.json" ] || [ -e "$HOME/.cli-remote/cc-external" ] || [ -L "$HOME/.cli-remote/cc-external" ]';
const nativeOnly = `if ${external}; then echo "external Claude requires cli-remoted" >&2; exit 126; fi; `;
const enter = (cwd: string) => centerGuard() + nativeOnly + `mkdir -p "$HOME"/${quote(hostDir(cwd))} && cd "$HOME"/${quote(hostDir(cwd))}`;

const writerLock = (id?: string) => id ? lockScript('"$HOME/.cli-remote/cc-locks"', id) + " && " : "";

/** The shell command the host runs: enter the folder, then exec claude. */
export const remoteCommand = (args: string[], env: Record<string, string>, cwd: string, writer?: string) =>
  `${enter(cwd)} && ${writerLock(writer)}${agentPath("cc")} && exec env ${Object.entries(env).map(([k, v]) => quote(`${k}=${v}`)).join(" ")} claude ${args.map(quote).join(" ")}`;

/** Copies a transcript from stdin into claude's projects folder on the host when missing or smaller. */
export function uploadCommand(sessionId: string, cwd: string, localBytes: number): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId) || !Number.isSafeInteger(localBytes) || localBytes < 0)
    throw new Error("invalid Claude transcript");
  const projects = `"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')"`;
  // SSH loss can deliver a clean EOF to cat. Only publish a complete
  // snapshot, under the original writer lock, in the pinned directory.
  const revision = `stat -c '%d:%i:%s:%y:%z:%h' -- "$F"`;
  return `${enter(cwd)} && ${writerLock(sessionId.toLowerCase())}P=${projects} &&
mkdir -p "$P" && [ ! -L "$P" ] && cd "$P" || exit 1
F=${quote(sessionId + ".jsonl")}
[ ! -L "$F" ] || exit 1
before=
if [ -e "$F" ]; then
  [ -f "$F" ] && [ "$(stat -c %h -- "$F")" = 1 ] && before=$(${revision}) && size=$(wc -c < "$F") || exit 1
  if [ "$size" -ge ${localBytes} ]; then cat >/dev/null; exit $?; fi
fi
T=$(mktemp .cli-remote-upload.XXXXXXXXXX) || exit 1
trap 'rm -f -- "$T"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$T" && [ "$(wc -c < "$T")" -eq ${localBytes} ] || exit 1
if [ -n "$before" ]; then
  [ "$(${revision})" = "$before" ] && mv -fT -- "$T" "$F" || exit 1
else
  mv -nT -- "$T" "$F" && [ ! -e "$T" ] || exit 1
fi
trap - EXIT`;
}

// Probe and MCP setup may have awaited since the original lookup. Hand
// SSH the descriptor we checked, never a path it would have to reopen.
function startUpload<T>(sessionId: string, cwd: string, file: string, start: (command: string, fd: number) => T) {
  const before = lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || localTranscript(sessionId, cwd) !== file)
    throw new Error("Claude transcript changed");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(fd, { bigint: true });
    if (actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1n)
      throw new Error("Claude transcript changed");
    return start(uploadCommand(sessionId, cwd, Number(actual.size)), fd);
  } finally { closeSync(fd); }
}

/** Asynchronously uploads a local transcript to the host before starting or attaching to claude. */
export async function uploadTranscript(
  sshBase: string[], sessionId: string, cwd: string, file: string, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const proc = startUpload(sessionId, cwd, file, (command, stdin) => Bun.spawn([...sshBase, command], {
    stdin, stdout: "ignore", stderr: "inherit", windowsHide: true,
  }));
  const abort = () => { try { proc.kill(); } catch {} };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const code = await proc.exited;
    if (code === 75) throw new Error("Claude session busy or lock unavailable");
    if (code !== 0) throw new Error("Claude transcript upload failed. Check center identity and SSH");
  } finally { signal?.removeEventListener("abort", abort); }
}

/** Runs claude on the host with these arguments, for `cli-remote cc --cli`. */
export function runRemote(host: string, args: string[], cwd: string, signal?: AbortSignal): Promise<number> {
  const tty = process.stdin.isTTY && process.stdout.isTTY ? "-t" : "-T";
  const maintenance = `if ${external}; then ${REMOTE_PATH} exec cli-remoted cc-auth ${args.map(quote).join(" ")}; fi; `;
  return Bun.spawn([...rsh(), tty, host, maintenance + remoteCommand(args, {}, cwd)], { signal, stdio: ["inherit", "inherit", "inherit"] }).exited;
}

const argument = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const daemonMode = () => Bun.env.CLI_REMOTE_DAEMON ?? Bun.env.CC_REMOTE_DAEMON;
export const daemonEnabled = () => daemonMode() !== "off";
export const daemonExplicitlyRequested = () => daemonMode() === "on";

export function useDaemon(probe?: HostProbe) {
  if (probe?.claude) checkVersion("cc", parseVersion(probe.claude));
  if (!daemonEnabled()) return false;
  if (!probe?.version) {
    throw new Error("cli-remoted required but unavailable. Run cli-remote daemon install on the host and check SSH.");
  }
  return true;
}

// Non-interactive ACP helpers (e.g. auth status) use the same service as
// query(). An explicit --cli stays a separate, interactive SSH operation.
export async function runHelper(host: string, args: string[]) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once("SIGTERM", abort).once("SIGINT", abort);
  try {
    const probe = daemonEnabled() ? await probeHost(host, false, 4000, false, controller.signal) : undefined;
    if (controller.signal.aborted) return 1;
    // daemonHelper installs its own signal handlers before returning.
    if (useDaemon(probe)) return daemonHelper(host, args, data => process.stdout.write(data));
    return await runRemote(host, args, process.cwd(), controller.signal);
  } finally {
    process.off("SIGTERM", abort).off("SIGINT", abort);
  }
}

export async function daemonHelper(host: string, args: string[], output: (chunk: string) => void) {
  const controller = new AbortController();
  const claude = bindingFor(process.cwd());
  const child = channel({
    ssh: [...rsh(), "-T", host],
    spawn: { claude, argv: ["claude", ...args], cwd: claude ? scopeDir(claude, process.env.CLI_REMOTE_CENTER_ID!) : hostDir(process.cwd()), env: {} },
    signal: controller.signal, onReject: () => invalidateProbeCache(host),
  });
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 15000);
  process.once("SIGTERM", abort).once("SIGINT", abort);
  try {
    return await new Promise<number>(resolve => {
      child.stdout!.setEncoding("utf8").on("data", output);
      child.once("exit", code => resolve(code ?? 1));
      child.once("error", () => resolve(1));
    });
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", abort).off("SIGINT", abort);
  }
}

export type HostProbe = { external?: boolean; root?: boolean; sandbox?: boolean; version?: string; claude?: string; ms: number };

type CacheEntry = { result: HostProbe; until: number };
const probeCache = new Map<string, CacheEntry>();
const cachePath = () => join(Bun.env.CLI_REMOTE_CACHE_DIR ?? join(home, ".cache", "cli-remote"), "probe.json");
const readCache = (file: string): Record<string, CacheEntry> => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; } };
const editCache = (file: string, fn: (data: Record<string, CacheEntry>) => void) => {
  try {
    const data = readCache(file);
    fn(data);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data));
  } catch {}
};

export function invalidateProbeCache(host?: string): void {
  const file = cachePath();
  for (const k of [...probeCache.keys()]) if (!host || k.startsWith(`${file}\0${host}\0`)) probeCache.delete(k);
  editCache(file, (data) => { for (const k of Object.keys(data)) if (!host || k.startsWith(`${host}\0`)) delete data[k]; });
}

/** Probes remote uid, `IS_SANDBOX`, and `cli-remoted` version (reading its wrapper header first), optionally plus `claude --version`. */
export async function probeHost(host: string, fresh = false, timeoutMs = 4000, withClaude = false, signal?: AbortSignal): Promise<HostProbe> {
  const checkDaemon = daemonEnabled(), file = cachePath();
  const diskKey = `${host}\0${Bun.hash(JSON.stringify(rsh()))}\0${checkDaemon ? "1" : "0"}`, memKey = `${file}\0${diskKey}`;
  if (!fresh && !withClaude) {
    const mem = probeCache.get(memKey);
    const hit = mem && Date.now() < mem.until ? mem : readCache(file)[diskKey];
    if (hit && Date.now() < hit.until && (!checkDaemon || hit.result.version)) { probeCache.set(memKey, hit); return hit.result; }
  }

  const daemonCmd = checkDaemon
    ? `w="$HOME/.local/bin/cli-remoted"; h=""; [ -x "$w" ] && { IFS= read -r _; IFS= read -r h; } < "$w"; case "$h" in "# cli-remoted "*" protocol="*) h=\${h#"# cli-remoted "}; d="\${h% protocol=*} (protocol \${h##* protocol=})" ;; *) d=$(${REMOTE_PATH} cli-remoted version --cc 2>/dev/null || true) ;; esac; `
    : `d=""; `;
  const directVersion = withClaude && !checkDaemon ? `; ${nativeOnly}${agentPath("cc")}; claude --version` : "";
  const cmd = `${daemonCmd}${withClaude && checkDaemon ? `if ${external}; then d="isolated:$d"; fi; ` : ""}printf '%s\\t%s\\t%s\\n' "$(id -u)" "\${IS_SANDBOX:-}" "$d"${directVersion}`;

  const start = Date.now();
  let res: HostProbe = { ms: 0 }, claude: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const proc = Bun.spawn([...rsh(), "-T", host, cmd], { signal, stdout: "pipe", stderr: withClaude ? "inherit" : "ignore", stdin: "ignore" });
    const out = await Promise.race([
      Promise.all([proc.exited, new Response(proc.stdout).text()]).catch(() => null),
      new Promise<null>((r) => { timer = setTimeout(() => { try { proc.kill(); } catch {} r(null); }, timeoutMs); }),
    ]);
    if (out?.[0] === 0) {
      const [first = "", ...rest] = out[1].split("\n");
      const [uid, sb, ...ver] = first.split("\t");
      if (ver.length && /^\d+$/.test(uid!)) {
        const banner = ver.join("\t").trim();
        res.external = banner.startsWith("isolated:");
        const version = checkDaemon ? banner.replace(/^isolated:/, "") || undefined : undefined;
        res = { external: res.external, root: uid === "0", sandbox: sb === "1", ...(version ? { version } : {}), ms: 0 };
        if (checkDaemon && rest[0]) res.claude = parseVersion(rest[0]);
        if (withClaude) claude = rest.join("\n").trim() || undefined;
      }
    }
  } catch {} finally { clearTimeout(timer); }
  res.ms = Date.now() - start;

  const entry = { result: res, until: Date.now() + ((checkDaemon ? Boolean(res.version) : res.root !== undefined) ? 5 * 60_000 : 60_000) };
  probeCache.set(memKey, entry);
  if (res.root !== undefined) editCache(file, (data) => {
    const now = Date.now();
    for (const k of Object.keys(data)) if (data[k]!.until <= now) delete data[k];
    data[diskKey] = entry;
  });
  return claude ? { ...res, claude } : res;
}

/** Spawns claude on the remote host over ssh (via daemon channel or direct ssh). */
export function spawner(host: string, cwd: string, env: Record<string, string>, useDaemon: boolean, uploadedResume?: string, stash?: ToolStash) {
  // This hook belongs to one SDK query. Only a persistent writer can be
  // resumed, with the same worker, directory and local history as before.
  const remoteSession: Reattachment & { canResume(id: string): boolean } = { canResume: () => false };
  const spawnClaude = (options: SpawnOptions): SpawnedProcess => {
    const added = Object.fromEntries(Object.entries(options.env).filter(
      (e): e is [string, string] => e[1] !== undefined && process.env[e[0]] !== e[1] && e[0] !== "CLAUDE_CONFIG_DIR",
    ));
    const base = [...rsh(), "-T", host];
    const { writer, resume, ephemeral } = sessionArgs(options.args);
    const transcript = resume ? localTranscript(resume, cwd) : undefined;
    if (resume && !transcript) throw new Error("unknown Claude session or wrong project directory");
    const claude = bindingFor(cwd);
    if (claude && !useDaemon) throw new Error("external Claude requires cli-remoted");
    if (!claude && transcript && resume && resume !== uploadedResume && !options.signal?.aborted) {
      const upload = startUpload(resume, cwd, transcript, (command, stdin) =>
        Bun.spawnSync([...base, command], { stdin, stdout: "ignore", stderr: "inherit" }));
      if (!upload.success) throw new Error("Claude transcript upload failed. Check center identity and SSH");
    }
    const remoteDir = claude ? scopeDir(claude, process.env.CLI_REMOTE_CENTER_ID!) : hostDir(cwd);
    const mergedEnv = { ...added, ...env }, session = { cwd, hostDir: remoteDir, ephemeral, mode: argument(options.args, "--permission-mode") ?? "default" };
    if (useDaemon) {
      if (writer) {
        const worker = nodeId(), project = realpathSync(cwd);
        remoteSession.canResume = id => writer === id && worker === nodeId() && project === realpathSync(cwd) &&
          !!localTranscript(id, cwd, true);
      }
      return proxy(channel({
        reattachment: writer ? remoteSession : undefined,
        ssh: base, workerHost: host, spawn: { claude, argv: ["claude", ...options.args], cwd: remoteDir, env: claude ? env : mergedEnv },
        signal: options.signal, onReject: () => invalidateProbeCache(host),
      }), session, stash);
    }
    const child = spawn(base[0]!, [...base.slice(1), remoteCommand(options.args, mergedEnv, cwd, writer)], { stdio: ["pipe", "pipe", "pipe"], signal: options.signal, windowsHide: true });
    child.stdout!.once("data", () => linkState("connected"));
    child.once("exit", code => linkState(code ? "failed" : "closed"));
    child.stderr!.on("data", (chunk) => process.stderr.write(chunk));
    return proxy(child, session, stash);
  };
  return Object.assign(spawnClaude, { remoteSession: useDaemon ? remoteSession : undefined });
}
