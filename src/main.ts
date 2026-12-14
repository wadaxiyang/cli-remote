#!/usr/bin/env -S bun --no-env-file
// Adapted from AkaraChen/cc-remote@95f5d79, MIT (see LICENSE).
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { randomUUID } from "node:crypto";
import pkg from "../package.json";
import { home, selfCmd } from "./platform";
import { frames, quote, type Frame } from "./wire";
import { serve } from "./codex/server";

const usage = `Usage: cli-remote codex [--host <ssh-host>] [doctor]
Run from the project directory. Default transport: ACP over stdio.
Host: --host, CLI_REMOTE_HOST, or ~/.config/cli-remote/host.
Set CLI_REMOTE_SSH to override ssh (e.g. "ssh -p 2222").`;

function fail(message: string): never {
  console.error("cli-remote:", message);
  process.exit(1);
}

async function host(flag?: string) {
  const file = Bun.file(join(home, ".config/cli-remote/host"));
  const found = flag ?? process.env.CLI_REMOTE_HOST ?? ((await file.exists()) ? (await file.text()).trim() : "");
  return found || fail("missing SSH host. See --help");
}

function start(target: string) {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-acp-"));
  const shim = join(dir, "codex");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const cmd = [...selfCmd(), "codex", "--host", target, "--app-server"];
  writeFileSync(shim, `#!/bin/sh\nexec ${cmd.map(quote).join(" ")} "$@"\n`, { mode: 0o700 });

  const env = { ...process.env };
  // Never offer worker credentials or custom provider overrides to the adapter.
  for (const name of ["CODEX_CONFIG", "MODEL_PROVIDER", "DEFAULT_AUTH_REQUEST", "APP_SERVER_LOGS",
    "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "INITIAL_AGENT_MODE"]) delete env[name];
  const adapter = spawn("node", [require.resolve("@agentclientprotocol/codex-acp")], {
    env: { ...env, CODEX_PATH: shim, CODEX_ACP_PROMPT_SUGGESTIONS: "false", NO_BROWSER: "1" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let closing = false;
  function shutdown(error?: Error) {
    if (closing) return;
    closing = true;
    if (error) {
      console.error("cli-remote:", error.message);
      process.exitCode = 1;
    }
    process.stdin.pause();
    adapter.stdin.end();
    setTimeout(() => adapter.kill("SIGTERM"), 3000).unref();
  }
  adapter.on("error", shutdown);
  adapter.stdin.on("error", shutdown);
  adapter.on("close", code => {
    process.exitCode ||= code ?? 1;
    process.stdin.pause();
  });
  process.on("SIGTERM", () => shutdown()).on("SIGINT", () => shutdown());
  process.stdin.on("end", () => shutdown());

  const toClient = (frame: Frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  const toAgent = (frame: Frame) => adapter.stdin.write(JSON.stringify(frame) + "\n");
  const creating = new Set<Frame["id"]>();
  const naming = new Map<Frame["id"], Frame>();
  frames(process.stdin, frame => {
    const { method, id, params } = frame;
    if (method === "session/new") creating.add(id);
    if (method && (/^(authenticate|auth\/(login|logout)|authentication\/logout|logout|providers\/|_session\/(archive|unarchive|batch_get|list\/)|session\/(fork|delete))/.test(method) ||
        params?.mcpServers?.length || params?.additionalDirectories?.length ||
        (params?.cwd && params.cwd !== process.cwd()))) {
      creating.delete(id);
      if (id != null) toClient({ jsonrpc: "2.0", id, error: { code: -32602, message: "unsupported operation or wrong project directory" } });
      return;
    }
    toAgent(frame);
  }, shutdown);
  frames(adapter.stdout, frame => {
    const { id, result } = frame;
    if (id != null && !frame.method) {
      // Advertise only supported ACP operations, keeping upstream extensions.
      if (result?.protocolVersion) {
        const caps = result.agentCapabilities ?? result.capabilities;
        result.authMethods = [];
        if (caps) {
          if (caps.auth) delete caps.auth.logout;
          delete caps.providers;
          delete caps.mcpCapabilities;
          const session = caps.sessionCapabilities ?? caps.session;
          if (session) {
            for (const key of ["fork", "delete", "additionalDirectories", "mcp"]) delete session[key];
          }
        }
      }
      const reply = naming.get(id);
      if (reply) {
        naming.delete(id);
        if (frame.error) return shutdown(new Error("could not set local session title"));
        return toClient(reply);
      }
      if (creating.delete(id) && result?.sessionId) {
        // Set the title before the first prompt to avoid an auxiliary model turn.
        const key = randomUUID();
        naming.set(key, frame);
        return toAgent({ jsonrpc: "2.0", id: key, method: "session/set_title", params: {
          sessionId: result.sessionId, title: `${basename(process.cwd())} · ${new Date().toISOString()}`,
        } });
      }
    }
    toClient(frame);
  }, shutdown);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) console.log(usage);
else if (args.includes("--version") || args.includes("-v")) console.log(pkg.version);
else {
  if (args.shift() !== "codex") fail(usage);
  let flag: string | undefined;
  let mode: "acp" | "doctor" | "shim" = "acp";
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--host") flag = args.shift() || fail("--host requires a value");
    else if (arg.startsWith("--host=")) flag = arg.slice(7);
    else if (arg === "doctor") mode = "doctor";
    else if (arg === "--app-server" && args.length === 1 && args.shift() === "app-server") mode = "shim";
    else fail("unsupported arguments. See --help");
  }
  const target = await host(flag);
  if (mode === "acp") start(target);
  else await serve(target, mode === "doctor");
}
