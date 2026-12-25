import { dlopen, ptr } from "bun:ffi";
import { constants, lstatSync } from "node:fs";

// Linux Lite runs on glibc. Node's fs bindings lack linkat for unnamed files
// and a way to detect metadata (including ACLs) lost on replacement.
const linuxFiles = () => dlopen("libc.so.6", {
  linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
  flistxattr: { args: ["i32", "ptr", "usize"], returns: "i64" },
});
let libc: ReturnType<typeof linuxFiles> | undefined;
const linux = () => libc ??= linuxFiles();

export function noAttributes(fd: number) {
  if (process.platform === "linux" && linux().symbols.flistxattr(fd, null, 0) !== 0n)
    throw new Error("Cannot safely preserve extended file attributes.");
}

// O_TMPFILE needs O_DIRECTORY and must not include O_EXCL when linking.
export const anonymousWrite = 0o20000000 | constants.O_DIRECTORY | constants.O_WRONLY;

export function requireNamed(error: unknown) {
  if (!["ENOTSUP", "EOPNOTSUPP", "EINVAL", "EISDIR"].includes((error as NodeJS.ErrnoException).code!)) throw error;
}

// AT_FDCWD and AT_SYMLINK_FOLLOW allow unprivileged publication via procfs.
// Never replace an existing entry, including a dangling symlink.
export function linkAnonymous(fd: number, path: string) {
  if (path.includes("\0")) throw new Error("invalid file path");
  const from = Buffer.from("/proc/self/fd/" + fd + "\0"), to = Buffer.from(path + "\0");
  if (linux().symbols.linkat(-100, ptr(from), -100, ptr(to), 0x400) === 0) return;
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw Object.assign(new Error("File already exists."), { code: "EEXIST" });
  throw new Error("Cannot link staged file in the destination directory.");
}
