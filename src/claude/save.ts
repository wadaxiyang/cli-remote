import { dlopen, ptr } from "bun:ffi";
import {
  type BigIntStats, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  realpathSync, renameSync, statSync, unlinkSync,
} from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

// Linux Lite runs on glibc. Node's fs bindings lack both linkat for unnamed
// files and a way to detect metadata (including ACLs) lost on replacement.
const linuxFiles = () => dlopen("libc.so.6", {
  linkat: { args: ["i32", "ptr", "i32", "ptr", "i32"], returns: "i32" },
  flistxattr: { args: ["i32", "ptr", "usize"], returns: "i64" },
});
let libc: ReturnType<typeof linuxFiles> | undefined;

export async function revision(path: string) {
  try {
    const info = await stat(path, { bigint: true });
    if (!info.isFile()) throw new Error("File tools require a regular file.");
    return info;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function unchanged(before: BigIntStats, current: BigIntStats) {
  if (!sameFile(before, current) || before.size !== current.size ||
      before.mtimeNs !== current.mtimeNs || before.ctimeNs !== current.ctimeNs)
    throw new Error("File changed during edit. Read the current file before retrying.");
}

function checkTarget(path: string, before: BigIntStats) {
  // Directory write permission alone must not authorize overwriting
  // a read-only file. Open without truncating and check the actual inode.
  if (before.nlink !== 1n || (before.mode & 0o7000n) || !(before.mode & 0o222n))
    throw new Error("Cannot safely replace a read-only, special or multiply linked file.");
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    unchanged(before, fstatSync(fd, { bigint: true }));
    if (libc && libc.symbols.flistxattr(fd, null, 0) !== 0n)
      throw new Error("Cannot safely preserve extended file attributes.");
  } finally { closeSync(fd); }
}

async function stage(dir: string, tmp: string, create: boolean) {
  if (libc) {
    // O_TMPFILE needs O_DIRECTORY and must not include O_EXCL when linking.
    // Partial data disappears even if the worker dies before publication.
    try {
      const flags = 0o20000000 | constants.O_DIRECTORY | constants.O_WRONLY;
      return { file: await open(dir, flags, create ? 0o666 : 0o600), named: false };
    } catch (e) {
      if (!["ENOTSUP", "EOPNOTSUPP", "EINVAL", "EISDIR"].includes((e as NodeJS.ErrnoException).code!)) throw e;
    }
  }
  return { file: await open(tmp, "wx", 0o600), named: true };
}

// The workspace lock serializes our own tools. Check the observed revision
// again after the async write for other editors. Never retry a publication.
export async function save(path: string, content: string, before: BigIntStats | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (process.platform === "linux") libc ??= linuxFiles();
  const target = before ? realpathSync(path) : path;
  const parent = dirname(target);
  if (before) checkTarget(target, before);
  else mkdirSync(parent, { recursive: true });

  // Pin the directory (O_PATH) for publishing and cleanup across renames.
  const fd = libc ? openSync(parent, 0o10000000 | constants.O_DIRECTORY) : undefined;
  try {
    const dir = fd === undefined ? parent : "/proc/self/fd/" + fd;
    const dest = join(dir, basename(target)), tmp = join(dir, ".cli-remote-" + crypto.randomUUID() + ".tmp");
    const staged = await stage(dir, tmp, !before);
    const { file } = staged;
    try {
      signal?.throwIfAborted();
      await file.writeFile(content);
      const info = await file.stat({ bigint: true });
      if (info.size !== BigInt(Buffer.byteLength(content))) throw new Error("Incomplete file write.");
      if (before && (before.uid !== info.uid || before.gid !== info.gid))
        throw new Error("Cannot safely preserve file ownership.");
      if (before || staged.named) {
        if (libc && libc.symbols.flistxattr(file.fd, null, 0) !== 0n)
          throw new Error("Cannot safely preserve extended file attributes.");
        await file.chmod(before ? Number(before.mode & 0o777n) : 0o666 & ~process.umask());
      }
      const named = staged.named && fstatSync(file.fd, { bigint: true });
      await file.sync();
      signal?.throwIfAborted();
      if ((before && realpathSync(path) !== target) ||
          (fd !== undefined && !sameFile(fstatSync(fd, { bigint: true }), statSync(parent, { bigint: true }))))
        throw new Error("File target changed during edit.");
      if (!named) {
        const from = Buffer.from("/proc/self/fd/" + file.fd + "\0"), to = Buffer.from((before ? tmp : dest) + "\0");
        // AT_FDCWD and AT_SYMLINK_FOLLOW allow an unprivileged link via procfs.
        if (libc!.symbols.linkat(-100, ptr(from), -100, ptr(to), 0x400) !== 0) {
          if (!before && lstatSync(dest, { throwIfNoEntry: false }))
            throw Object.assign(new Error("File already exists."), { code: "EEXIST" });
          throw new Error("Cannot link staged file in the destination directory.");
        }
        if (!before) return;
        staged.named = true;
      } else {
        unchanged(named, lstatSync(tmp, { bigint: true }));
      }
      if (before) {
        unchanged(before, lstatSync(dest, { bigint: true }));
        renameSync(tmp, dest);
        staged.named = false;
      } else {
        // Exclusive even if an external editor created dest meanwhile.
        linkSync(tmp, dest);
      }
    } finally {
      try {
        if (staged.named) {
          const entry = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
          if (entry && sameFile(fstatSync(file.fd, { bigint: true }), entry)) unlinkSync(tmp);
        }
      } finally { await file.close(); }
    }
  } finally { if (fd !== undefined) closeSync(fd); }
}
