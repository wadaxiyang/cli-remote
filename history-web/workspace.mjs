import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

// Shared by Web on save and Lite on every turn. Never create a user-supplied path.
export function workspace(home, input) {
  if (typeof input !== "string" || /[\x00-\x1f\x7f]/.test(input) || input.length > 4096)
    throw Error("invalid path");
  const value = input.trim();
  if (!value) return;
  const path = (value.startsWith("~/") ? join(home, value.slice(2)) : value).replace(/\/+$/, "");
  if (!isAbsolute(path) || value.split("/").includes("..") || path !== resolve(path) ||
      path === "/" || path === home || home.startsWith(path + "/") ||
      path.split("/").some((part) => [".cli-remote", ".ssh", ".gnupg", ".config", ".git", ".claude", ".codex", ".local"].includes(part)))
    throw Error("unsafe directory");
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory() || st.uid !== BigInt(process.getuid()) || (st.mode & 2n) || realpathSync(path) !== path)
    throw Error("unsafe directory");
  accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
  const id = createHash("sha256").update(JSON.stringify([path, String(st.dev), String(st.ino), String(st.birthtimeNs)])).digest("hex");
  return { path, id };
}
