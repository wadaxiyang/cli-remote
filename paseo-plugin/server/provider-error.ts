// Only surface known categories. SSH and upstream diagnostics can contain account data.
export function providerError(backend: "cc" | "grok", reason: unknown) {
  const name = backend === "cc" ? "Claude Code" : "Grok";
  switch (reason) {
    case "login": return backend === "cc" ? "Sign in to Claude Code on the center." : "Sign in with grok login on the center.";
    case "missing_cli": return "Install " + name + " on the center.";
    case "network": return "The center could not reach " + name + ". Check DNS and network connectivity.";
    case "timeout": return name + " request timed out. Retry or check the center network.";
    case "upstream": return name + " service unavailable. Try again later.";
    case "protocol": return "Unexpected " + name + " response. Check CLI versions and run cli-remote doctor --backend " + backend + ".";
    case "query_failed": return name + " query failed. Check the CLI on the center.";
  }
}
