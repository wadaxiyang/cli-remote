// Local model responses for the long-running native CLI pair. Each backend
// gets one outstanding synthetic prompt. Only fixed fixture tools can be sent.
import { mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexBinary } from "../../src/distribution/runtime";
import { quote } from "../../src/wire";
import { stream } from "./claude-stream";
import { codexConfig, codexStream } from "./codex-stream";

const command = "pwd >> executions && sleep 0.3 && cat marker";
const edits = { direct: "valid.txt", queued: "queued.txt", linked: "link/item.txt" };
type Probe = { prompt: string; marker: string; work: string; calls: number; edit?: keyof typeof edits };

export function nativeModels(center: string, watchAuth = false) {
  const claude = process.env.CLI_REMOTE_TEST_CLAUDE_BIN ??
    require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  const probes = new Map<string, Probe>();
  let failed = false;
  const invalid = () => {
    failed = true;
    return new Response(null, { status: 400 });
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const cc = path.endsWith("/messages");
      if (!cc && !path.endsWith("/responses")) return Response.json({});
      const body: any = await req.json();
      if (cc && !body.stream) return Response.json({ id: "msg_aux", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: "Fixture" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      if (cc && (!body.tools?.length || body.output_config?.format)) return stream(body.model);
      const probe = probes.get(cc ? "cc" : "codex");
      if (!probe || ++probe.calls > 2) return invalid();
      const last = cc ? body.messages.findLast((m: any) => m.role === "user") : body.input.at(-1);
      const id = crypto.randomUUID();
      if (probe.calls === 1) {
        if (!last || !JSON.stringify(last).includes(probe.prompt)) return invalid();
        if (cc && probe.edit) return stream(body.model, { name: "mcp__cc__Write",
          input: { file_path: edits[probe.edit], content: probe.marker } });
        return cc ? stream(body.model, { name: "mcp__cc__Bash", input: { command } }) :
          codexStream(body.model, { type: "function_call", name: "exec_command", id: "fc_" + id,
            call_id: "c_" + id, arguments: JSON.stringify({ cmd: "pwd && cat marker && sleep 0.3" }) }, id);
      }
      const result = cc ? last?.content?.findLast((b: any) => b.type === "tool_result") :
        last?.type === "function_call_output" ? last : undefined;
      if (cc && probe.edit) {
        if (!result || !!result.is_error !== (probe.edit !== "direct")) return invalid();
        return stream(body.model, undefined, "edit checked");
      }
      if (!result || !JSON.stringify(result).includes(probe.marker) ||
          (!cc && !JSON.stringify(result).includes(probe.work))) return invalid();
      return cc ? stream(body.model, undefined, probe.marker) : codexStream(body.model, {
        type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: probe.marker }],
      }, id);
    },
    error: invalid,
  });
  try {
    const bin = join(center, ".local/bin");
    writeFileSync(join(bin, "codex"), `#!/bin/sh
export GIT_ALLOW_PROTOCOL=file
export HTTPS_PROXY=http://127.0.0.1:0 HTTP_PROXY=http://127.0.0.1:0 NO_PROXY=127.0.0.1,localhost
exec ${quote(codexBinary())} "$@"
`, { mode: 0o700 });
    mkdirSync(join(center, ".codex"));
    writeFileSync(join(center, ".codex/config.toml"), codexConfig(server.port));
    // One byte per invocation, no arguments, output or account information.
    const auth = join(center, "status-starts");
    if (watchAuth) writeFileSync(auth, "");
    writeFileSync(join(bin, "claude"), `#!/bin/sh
${watchAuth ? 'case " $* " in *" auth status "*) printf . >> "$HOME/status-starts" ;; esac' : ""}
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1 GIT_ALLOW_PROTOCOL=file
export ANTHROPIC_API_KEY=mock CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false
exec ${quote(realpathSync(claude))} "$@"
`, { mode: 0o700 });
    return {
      authCount: () => statSync(auth).size,
      start(backend: string, marker: string, work: string, edit?: keyof typeof edits) {
        const probe = { prompt: "probe " + crypto.randomUUID(), marker, work, calls: 0, edit };
        probes.set(backend, probe);
        return { prompt: probe.prompt, calls: () => probe.calls, verified: () => !failed && probe.calls === 2 };
      },
      ok: () => !failed,
      close: () => server.stop(true),
    };
  } catch (error) {
    server.stop(true);
    throw error;
  }
}
