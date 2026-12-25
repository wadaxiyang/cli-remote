import { consumePolicy } from "../session-policy";
import { printInstructionCheck } from "../instructions";
import type { CodexMode } from "./permissions";
import { directActivity, linkState } from "../connections";
import { category, logEvent } from "../logs";
import pkg from "../../package.json";
import { frames, type Frame } from "../wire";
import { Bridge } from "./bridge";
import { Sessions } from "../sessions";
import { checkPermissions } from "./sandbox";
import { connect } from "./transport";

// CODEX_PATH entry point. doctor exercises the same authenticated tunnel and
// environment registration as a real session, without starting a model turn.
export async function serve(host: string, doctor: boolean, permission?: CodexMode) {
  consumePolicy();
  const controller = new AbortController();
  const stop = (error?: Error) => {
    if (controller.signal.aborted) return;
    if (error) {
      if (!doctor) linkState("failed", 0, error.message.endsWith("handshake timed out") ? "timeout" : undefined);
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
    // Local CODEX_PATH notification. The adapter waits before accepting a
    // new turn. On loss its normal process supervisor resumes the thread.
    const channel = await connect(host, controller.signal, stop, sessions.present, doctor ? undefined : pending => {
      process.stdout.write(JSON.stringify({ method: "cliRemote/reconnecting", params: { pending } }) + "\n");
    });
    const bridge = new Bridge(sessions, channel,
      frame => {
        if (frame.method === "thread/start" || frame.method === "thread/resume") channel.ssh.openingThread?.();
        channel.ssh.stdin.write(JSON.stringify(frame) + "\n");
      },
      doctor ? report : frame => process.stdout.write(JSON.stringify(frame) + "\n"),
      stop, () => { if (!doctor) { clearTimeout(timer); linkState("connected"); } });
    if (!doctor) channel.ssh.drainWhenIdle?.(() => bridge.idle, stop, () => bridge.activity);
    function report(frame: Frame) {
      if (frame.method) return;
      if (frame.error && frame.id !== 3) return stop(new Error("remote account check failed"));
      if (frame.id === 1) {
        console.log(`remote: ${frame.result.userAgent?.split(" ")[0] ?? "unknown"} via ${host}`);
        console.log("transport:", process.env.CLI_REMOTE_DAEMON !== "off" ? "cli-remoted" : "SSH forwarding");
        console.log(`exec-server: authenticated, ${sessions.cwd}`);
        printInstructionCheck(sessions.cwd, "codex");
        bridge.fromClient({ id: 2, method: "account/read", params: { refreshToken: false } });
      } else if (frame.id === 2) {
        if (!frame.result.account && frame.result.requiresOpenaiAuth) return stop(new Error("run codex login on the SSH host"));
        console.log("account:", frame.result.account?.type ?? "custom provider");
        bridge.fromClient({ id: 3, method: "configRequirements/read" });
      } else if (frame.id === 3) {
        try { checkPermissions(frame.error ? undefined : frame.result?.requirements, permission); stop(); } catch (e) { stop(e as Error); }
      }
    }
    const sample = !doctor && !channel.ssh.drainWhenIdle ? directActivity(() => bridge.activity) : undefined;
    frames(channel.ssh.stdout, frame => { bridge.fromServer(frame); sample?.(true); }, stop);
    if (doctor) {
      bridge.fromClient({ id: 1, method: "initialize", params: { clientInfo: { name: "cli-remote", version: pkg.version } } });
    } else {
      frames(process.stdin, frame => { bridge.fromClient(frame); sample?.(false); }, stop);
    }
  } catch (error) {
    stop(error as Error);
  }
}
