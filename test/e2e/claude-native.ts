import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Used with both the ordinary local Messages fixture and isolated OAuth.
export function parallelWorkers() {
  const prompts = [crypto.randomUUID(), crypto.randomUUID()];
  const replies = [crypto.randomUUID(), crypto.randomUUID()];
  const cancelPrompt = crypto.randomUUID();
  let cancel: (() => void) | undefined;
  const pending = new Set<number>();
  const barrier = Promise.withResolvers<void>();
  let unexpected = 0, resumed = false;
  return {
    prompts, replies, cancelPrompt,
    cancelWhenReceived(action: () => void) { cancel = action; },
    async parallel(messages: unknown[]) {
      const history = JSON.stringify(messages);
      if (cancel && history.includes(cancelPrompt)) {
        cancel();
        cancel = undefined;
        await Bun.sleep(2000);
        return "unexpected completion";
      }
      // Claude can append system reminders after the user content.
      const i = prompts.findIndex((id, index) => history.includes(id) && !history.includes(replies[index]));
      if (i < 0) {
        if (history.includes("write denied.txt")) {
          resumed = history.includes(prompts[0]) && history.includes(replies[0]) &&
            !history.includes(prompts[1]) && !history.includes(replies[1]);
        }
        return;
      }
      if (pending.has(i) || history.includes(prompts[1-i]) || history.includes(replies[1-i]) ||
          (i === 1 && history.includes("write worker.txt"))) unexpected++;
      pending.add(i);
      // The first prompt must stay in flight until the other worker gets here.
      if (pending.size === 2) barrier.resolve();
      await Promise.race([barrier.promise, Bun.sleep(8000)]);
      if (pending.size !== 2) unexpected++;
      return replies[i];
    },
    check() {
      if (unexpected || !resumed || pending.size !== 2) throw new Error("Missing concurrent or restored project context");
    },
  };
}

// Only the isolated harness may direct OAuth and model requests to this server.
export function nativeFixture(root: string) {
  const interfaces = readFileSync("/proc/net/dev", "utf8").split("\n").slice(2)
    .filter(Boolean).map(line => line.split(":")[0].trim());
  const cert = readFileSync(join(root, "certs/ca-certificates.crt"));
  if (process.getuid!() === 0 || interfaces.join(",") !== "lo" ||
      !cert.equals(readFileSync("/etc/ssl/certs/ca-certificates.crt")) ||
      !readFileSync(join(root, "hosts")).equals(readFileSync("/etc/hosts"))) {
    throw new Error("Run scripts/test-claude-native.sh in an isolated test environment");
  }

  const refresh = "fixture-" + crypto.randomUUID();
  const token = "fixture-" + crypto.randomUUID();
  const scopes = ["user:inference", "user:profile", "user:sessions:claude_code", "user:mcp_servers", "user:file_upload"];
  const workers = parallelWorkers();
  let authorized = 0, unexpected = 0, rotations = 0;
  let credentials = "";
  return {
    listener: { port: 443, tls: { key: readFileSync(join(root, "key")), cert } },
    ...workers,
    async exchange(req: Request) {
      if (++rotations !== 1 || !(await req.text()).includes(refresh)) {
        unexpected++;
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ access_token: token, refresh_token: token, expires_in: 3600,
        token_type: "Bearer", scope: scopes.join(" ") });
    },
    expire() {
      const data = JSON.parse(readFileSync(credentials, "utf8"));
      data.claudeAiOauth.expiresAt = Date.now() - 900000;
      writeFileSync(credentials, JSON.stringify(data), { mode: 0o600 });
    },
    inspect(req: Request) {
      if (req.headers.get("authorization") === "Bearer " + token) authorized++;
      else unexpected++;
    },
    check() {
      if (!authorized || unexpected) throw new Error("Expected only simulated OAuth model requests");
      if (rotations !== 1 || JSON.parse(readFileSync(credentials, "utf8")).claudeAiOauth.accessToken !== token) {
        throw new Error("Expected one persistent simulated OAuth refresh");
      }
      workers.check();
      console.log("Simulated model requests", authorized, "refreshes", rotations, "parallel workers", workers.prompts.length, "resume verified");
    },
    install(host: string, cli: string, lite: string, version: string) {
      const launcher = join(host, ".local/bin/test-launcher");
      const state = join(host, ".cli-remote/claude-linux");
      const account = join(state, ".claude");
      symlinkSync(cli, join(host, ".local/bin/claude"));
      // Only the extra CA is specific to this test. Run the installed launcher
      // and native Claude Code without changing runtime policy or credentials.
      writeFileSync(launcher, `#!/bin/sh
export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
exec /usr/local/libexec/cli-remote-claude "$@"
`, { mode: 0o700 });
      mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), '{"role":"center"}');
      const init = Bun.spawnSync([lite, "runtime", "init", "cc", "--launcher", launcher, "--system-version", version], {
        cwd: host, env: { HOME: host, SHELL: "/bin/bash", PATH: "/usr/bin:/bin" },
      });
      if (!init.success) throw new Error("Test runtime initialization failed: " + init.stderr.toString());
      const save = (file: string, value: unknown) =>
        writeFileSync(join(account, file), JSON.stringify(value), { mode: 0o600, flag: "wx" });
      credentials = join(account, ".credentials.json");
      save(".credentials.json", { claudeAiOauth: {
        accessToken: "fixture-" + crypto.randomUUID(), refreshToken: refresh, expiresAt: Date.now() + 3600000,
        scopes, subscriptionType: "max", rateLimitTier: "default_claude_max_20x",
      } });
      save(".claude.json", { hasCompletedOnboarding: true, oauthAccount: {
        accountUuid: crypto.randomUUID(), organizationUuid: crypto.randomUUID(), emailAddress: "test@example.invalid",
      } });
      return { launcher, env: state };
    },
  };
}
