import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

export function collect(host, node) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(host)) throw Error("Use a configured SSH alias");
  if (node && !/^\/[a-zA-Z0-9_./+-]+$/.test(node)) throw Error("Expected an absolute Paseo Node path");
  const sh = readFileSync(new URL("worker.sh", import.meta.url), "utf8");
  const extra = node
    ? `\n${node} --input-type=module <<'JS'\n${readFileSync(new URL("paseo.mjs", import.meta.url), "utf8")}\nJS\n`
    : "";
  const script = sh + extra + "printf 'done\\n'\n";
  return execFileSync(
    "ssh",
    [
      "-T",
      "-oBatchMode=yes",
      "-oForwardAgent=no",
      "-oStrictHostKeyChecking=yes",
      "-oConnectTimeout=10",
      host,
      "sh -s",
    ],
    {
      input: script,
      encoding: "utf8",
      timeout: 45_000,
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: 32 * 1024 * 1024,
    },
  );
}
