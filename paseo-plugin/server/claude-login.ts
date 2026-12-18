import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { ClaudeLogin, Connection } from "../shared/settings";
import { launch, run, status } from "./launch";

const unavailable: ClaudeLogin = { state: "unavailable" };
const auth = z.object({
  loggedIn: z.boolean(),
  loginExpiresAt: z.iso.datetime({ offset: true }).nullish(),
});

// Keep the account, email, organization and diagnostic output inside this call.
// Claude exits 1 with a valid loggedIn:false report when signed out.
export async function checkLogin(c: Connection, host: string, signal: AbortSignal): Promise<ClaudeLogin> {
  const plan = launch(c);
  // Older worker launchers handle --cli themselves, even after a signed update.
  // They can read the ordinary account while ACP uses the isolated login.
  const base = await run({ ...plan, env: { ...plan.env, CLI_REMOTE_PIN: "1" } }, ["--version"], 5_000, signal);
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(base.output);
  if (!base.ok || !v || signal.aborted) return unavailable;
  if (+v[1] === 0 && (+v[2] < 2 || (+v[2] === 2 && +v[3] < 3))) return { state: "oldLauncher" };
  const result = await run(plan, ["cc", "--host", host, "--cli", "auth", "status"], 20_000, signal);
  let raw: unknown;
  try { raw = JSON.parse(result.output); } catch { return unavailable; }
  const data = auth.safeParse(raw);
  if (!data.success) return unavailable;
  if (!data.data.loggedIn) return { state: "signedOut" };
  if (!result.ok) return unavailable;
  const expiresAt = data.data.loginExpiresAt;
  return expiresAt ? { state: "signedIn", expiresAt: Date.parse(expiresAt) } : { state: "signedIn" };
}

const day = 86_400_000;
export function loginAlert(login: ClaudeLogin, now: number) {
  if (login.state === "signedOut") return "signedOut";
  if (login.state !== "signedIn" || login.expiresAt == null) return;
  const left = login.expiresAt - now;
  return left <= 0 ? "expired" : left <= day ? "1d" : left <= 3 * day ? "3d" : left <= 7 * day ? "7d" : undefined;
}

export function loginMonitor(
  read: () => Promise<Connection>,
  send: PluginServerContext["notifications"]["send"],
  check = checkLogin,
) {
  let controller = new AbortController();
  let pending: Promise<ClaudeLogin> | undefined;
  let sent: string | undefined;
  async function inspect(c: Connection, signal: AbortSignal): Promise<ClaudeLogin> {
    const host = c.host || process.env.CLI_REMOTE_HOST || process.env.CC_REMOTE_HOST || (await status(c, false)).host;
    if (!host || signal.aborted) return unavailable;
    const login = await check(c, host, signal);
    if (signal.aborted) return unavailable;
    if (!c.ccLoginAlerts || login.state === "unavailable" || login.state === "oldLauncher") return login;
    const level = loginAlert(login, Date.now());
    if (!level) {
      if (login.expiresAt != null) sent = undefined;
      return login;
    }
    const key = hashAccountKey(JSON.stringify(["cc-login", host, c.command, c.sshCommand, login.expiresAt, level]));
    if (sent === key) return login;
    const reason = level === "signedOut" ? "未登录 / Signed out" : level === "expired" ? "登录已到期 / Sign-in expired"
      : "登录将在 " + level[0] + " 天内到期 / Sign-in expires within " + level;
    const date = login.expiresAt ? new Date(login.expiresAt).toISOString().slice(0, 10) + " UTC · " : "";
    try {
      const result = await send({
        key, title: "Claude Code · " + reason,
        body: date + "请尽快重新登录。点按查看命令。 / Sign in again. Tap for instructions.",
        open: { type: "screen", screenId: "overview" },
      });
      if (!signal.aborted && (result.status === "sent" || result.status === "deduplicated")) sent = key;
    } catch { /* Retry on the next check. Never surface the raw error. */ }
    return login;
  }

  async function refresh(background = false): Promise<ClaudeLogin> {
    const signal = controller.signal;
    const c = await read().catch(() => undefined);
    if (!c || signal.aborted) return unavailable;
    if (!c.cc || (background && !c.ccLoginAlerts)) return { state: "disabled" };
    if (pending) return pending;
    const request = inspect(c, signal).catch(() => unavailable).finally(() => {
      if (pending === request) pending = undefined;
    });
    pending = request;
    return request;
  }
  function invalidate() {
    controller.abort();
    controller = new AbortController();
    pending = undefined;
    void refresh(true);
  }
  const timer = setInterval(() => void refresh(true), 3_600_000);
  timer.unref();
  void refresh(true);
  return { refresh, invalidate, close() { clearInterval(timer); controller.abort(); } };
}
