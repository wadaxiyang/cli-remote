export type Transient = "timeout" | "network" | "upstream";
type Reason = Transient | "login" | "protocol" | "missing_cli" | "query_failed" | "no_quota";
export type Failure = { status: "error" | "unavailable"; reason: Reason };
export function failure(reason: Reason): Failure {
  return { status: reason === "login" || reason === "no_quota" ? "unavailable" : "error", reason };
}

// Classify locally. Neither stderr nor the original ACP error leaves the center.
export function classify(text: string): Reason {
  if (/unauthenticated|unauthorized|not.logged.in|signed.out|login.required|^login$|sign.in.required|authentication.required|not.authenticated|logged.out|grok login|\b401\b/i.test(text)) return "login";
  if (/timed?[ _-]?out|deadline.exceeded|ETIMEDOUT/i.test(text)) return "timeout";
  if (/ECONN|EAI_AGAIN|ENOTFOUND|dns error|connection (reset|refused)|network|error sending request|fetch failed/i.test(text)) return "network";
  if (/\b50[0234]\b|service.unavailable|bad.gateway|internal.server.error/i.test(text)) return "upstream";
  return "query_failed";
}
