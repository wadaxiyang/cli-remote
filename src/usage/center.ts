import { promisify } from "node:util";
import { classify, failure } from "../catalog/errors";
import { cachedQuery } from "../catalog/query";
import { spawn, execFile } from "node:child_process";
import { agentTarget } from "../managed/paths";
import { dshBalance } from "../dsh/balance";
import { createLineParser } from "../wire";
import { serviceEnv } from "../daemon";
import { runtimeIdentity } from "../claude/runtime";
import { claudeReport, codexReport, grokReport, selected, type Backend, type Report, type Selection } from "./report";

type Options = { binary: string; cwd: string; env: NodeJS.ProcessEnv; controller: AbortController };

async function claude({ binary, cwd, env, controller }: Options): Promise<Report> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  controller.signal.throwIfAborted();
  // Keep the control channel open without sending a user message or saving a session.
  const done = Promise.withResolvers<void>();
  const session = query({
    prompt: (async function* () { await done.promise; })(),
    options: {
      pathToClaudeCodeExecutable: binary, cwd, env, abortController: controller,
      persistSession: false, tools: [], settingSources: [], strictMcpConfig: true,
      settings: { disableAllHooks: true },
    },
  });
  try {
    const usage = await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
    return claudeReport(usage);
  } finally {
    done.resolve();
    session.close();
  }
}

function codex({ binary, cwd, env, controller }: Options): Promise<Report> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["app-server", "--stdio"], {
      cwd, env, stdio: ["pipe", "pipe", "ignore"], signal: controller.signal,
    });
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    let initialized = false;
    const parser = createLineParser(line => {
      try {
        const msg = JSON.parse(line);
        if (msg.method || msg.id !== (initialized ? 2 : 1)) return;
        if (msg.error) {
          if (initialized && /authentication required|not logged in|requires ChatGPT/i.test(msg.error.message)) {
            resolve({ status: "unavailable", reason: "login" });
          } else reject(new Error("rate limits unavailable"));
        } else if (!initialized) {
          initialized = true;
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read", params: null });
        } else resolve(codexReport(msg.result));
      } catch (e) { reject(e); }
    }, reject, 1024 * 1024);
    child.once("error", reject).once("close", () => reject(new Error("app-server closed")));
    child.stdin.on("error", reject);
    child.stdout.on("error", reject).on("data", parser.push);
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "cli-remote", version: "1" } } });
  });
}

async function read(backend: Exclude<Backend, "grok">, cwd: string, controller: AbortController): Promise<Report> {
  const { env, binary } = agentTarget(backend, serviceEnv());
  if (!binary) return { status: "error", reason: "missing_cli" };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 12_000);
  try {
    if (backend === "dsh") return await dshBalance(binary, cwd, env, controller.signal);
    return await (backend === "cc" ? claude : codex)({ binary, cwd, env, controller });
  } catch {
    // SDK errors and raw server frames may contain account data.
    return { status: "error", reason: timedOut ? "timeout" : "query_failed" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function usageService(dir: string) {
  const grok = cachedQuery<Extract<Report, { status: "available" }>>(async ({ binary, env }, signal) => {
    let output: string;
    try {
      const { stdout } = await promisify(execFile)(binary, ["usage", "--json"], {
        cwd: dir, env, signal, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
      });
      output = stdout;
    } catch (error) {
      const e = error as { stderr?: string; stdout?: string };
      return failure(signal.aborted ? "timeout" : classify([e.stderr, e.stdout].join(" ")));
    }
    try { return grokReport(JSON.parse(output)); }
    catch { return failure("protocol"); }
  }, 60_000, 18_000, report => Math.min(...report.windows.map(w => w.resetsAt ? Date.parse(w.resetsAt) : Infinity)));
  const cache = new Map<Backend, { result: Report; expires: number }>();
  const active = new Map<Backend, { promise: Promise<Report>; controller: AbortController }>();
  let lastRuntime: string | undefined;
  function get(backend: Backend, refresh: boolean) {
    if (backend === "grok") return grok.query(refresh);
    const runtime = backend === "cc" ? runtimeIdentity() : undefined;
    if (backend === "cc" && lastRuntime !== runtime) {
      lastRuntime = runtime;
      active.get(backend)?.controller.abort();
      active.delete(backend);
      cache.delete(backend);
    }
    if (runtime === "unavailable") return { status: "error", reason: "missing_cli" };
    const pending = active.get(backend);
    if (pending) return pending.promise;
    const hit = cache.get(backend);
    if (!refresh && hit && hit.expires > Date.now()) return hit.result;
    cache.delete(backend);
    const controller = new AbortController();
    const promise = read(backend, dir, controller).then(result => {
      if (backend === "cc" && (runtimeIdentity() !== runtime || active.get(backend)?.controller !== controller)) {
        return { status: "error", reason: "query_failed" } as Report;
      }
      if (result.status === "available") {
        const resets = result.windows.flatMap(w => w.resetsAt ? [Date.parse(w.resetsAt)] : []);
        cache.set(backend, { result, expires: Math.min(Date.now() + 60_000, ...resets) });
      }
      return result;
    }).finally(() => { if (active.get(backend)?.controller === controller) active.delete(backend); });
    active.set(backend, { promise, controller });
    return promise;
  }
  return {
    async query(name: Selection, refresh: boolean) {
      return Object.fromEntries(await Promise.all(selected(name).map(async b => [b, await get(b, refresh)])));
    },
    stop() { grok.stop(); for (const job of active.values()) job.controller.abort(); },
  };
}
