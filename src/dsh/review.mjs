// Loaded as a Cordis plugin by DSH on the center. The bundled official
// auto-review package owns classification. No credentials or model client here.
export const name = "cli-remote-review";
export const inject = ["permissionPresets", "tools"];

export function apply(ctx) {
  const port = process.env.CLI_REMOTE_REVIEW_PORT;
  const secret = process.env.CLI_REMOTE_REVIEW_SECRET;
  delete process.env.CLI_REMOTE_REVIEW_PORT;
  delete process.env.CLI_REMOTE_REVIEW_SECRET;
  if (!port || !secret) return;
  async function worker(body, signal) {
    const response = await fetch("http://127.0.0.1:" + port + "/dsh-review", {
      method: "POST", redirect: "error", signal,
      headers: { "x-cli-remote-token": secret, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error("worker review unavailable");
    return response.json();
  }
  const presets = ctx.permissionPresets;
  // The official package installs its hook before registering Auto. Prepend
  // ours afterwards so next() includes the actual upstream decision.
  const timer = setInterval(() => {
    if (!presets.names.includes("auto")) return;
    clearInterval(timer);
    ctx.on("tools/pre-execute", async (exec, next) => {
      const session = exec.agent?.session;
      if (!session) return next();
      const id = session.id;
      const { turn } = await worker({ id, op: "mode" }, exec.signal);
      if (!turn) {
        if (presets.current(session) === "auto") presets.set(session, "workspace-write");
        return next();
      }
      if (!presets.names.includes("auto")) return { kind: "cancel" };
      if (presets.current(session) !== "auto") presets.set(session, "auto");
      if (presets.current(session) !== "auto") return { kind: "cancel" };
      const decision = await next();
      if (!exec.name.startsWith("mcp__worker") || !["allow", "ask"].includes(decision.kind)) return decision;
      if (presets.current(session) !== "auto" || !presets.names.includes("auto")) return { kind: "cancel" };
      const { approved } = await worker({ op: decision.kind, id, turn, title: exec.name.slice(5), input: exec.arguments }, exec.signal);
      return approved ? { kind: "allow" } : { kind: "cancel" };
    }, { prepend: true });
    void worker({ op: "ready" }, AbortSignal.timeout(10000)).catch(() => {});
  }, 10);
  timer.unref();
  ctx.effect(() => () => clearInterval(timer));
}
