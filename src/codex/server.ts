import { category, logEvent } from "../logs";
import pkg from "../../package.json";
import { frames, type Frame } from "../wire";
import { Bridge } from "./bridge";
import { Sessions } from "../sessions";
import { checkSandbox } from "./sandbox";
import { connect } from "./transport";

// CODEX_PATH entry point. doctor exercises the same authenticated tunnel and
// environment registration as a real session, without starting a model turn.
export async function serve(host: string, doctor: boolean) {
  const controller = new AbortController();
  const stop = (error?: Error) => {
    if (controller.signal.aborted) return;
    if (error) {
      logEvent("codex", "failed", category(error));
      console.error("cli-remote:", error.message);
    }
    process.exitCode = error ? 1 : 0;
    clearTimeout(timer);
    controller.abort();
    process.stdin.pause();
  };
  const timer = setTimeout(() => stop(new Error("Codex handshake timed out")), 25_000);
  process.once("SIGTERM", () => stop()).once("SIGINT", () => stop());
  if (!doctor) process.stdin.once("end", () => stop());
  try {
    const sessions = new Sessions("codex", host, process.cwd());
    const channel = await connect(host, controller.signal, stop);
    const bridge = new Bridge(sessions, channel,
      frame => channel.ssh.stdin.write(JSON.stringify(frame) + "\n"),
      doctor ? report : frame => process.stdout.write(JSON.stringify(frame) + "\n"),
      stop, () => { if (!doctor) clearTimeout(timer); });
    function report(frame: Frame) {
      if (frame.method) return;
      if (frame.error) return stop(new Error("remote account check failed"));
      if (frame.id === 1) {
        console.log(`remote: ${frame.result.userAgent?.split(" ")[0] ?? "unknown"} via ${host}`);
        console.log("transport:", process.env.CLI_REMOTE_DAEMON === "on" ? "cli-remoted" : "SSH forwarding");
        console.log(`exec-server: authenticated, ${sessions.cwd}`);
        bridge.fromClient({ id: 2, method: "account/read", params: { refreshToken: false } });
      } else if (frame.id === 2) {
        if (!frame.result.account && frame.result.requiresOpenaiAuth) return stop(new Error("run codex login on the SSH host"));
        console.log("account:", frame.result.account?.type ?? "custom provider");
        try { checkSandbox(); stop(); } catch (e) { stop(e as Error); }
      }
    }
    frames(channel.ssh.stdout, bridge.fromServer, stop);
    if (doctor) {
      bridge.fromClient({ id: 1, method: "initialize", params: { clientInfo: { name: "cli-remote", version: pkg.version } } });
    } else {
      frames(process.stdin, bridge.fromClient, stop);
    }
  } catch (error) {
    stop(error as Error);
  }
}
