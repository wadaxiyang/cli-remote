// Linux test recorder for read-only Codex. Watch one regular marker file in
// our disposable worker project. Writing the next marker cannot count as a
// read. Each command must read and close it before returning its result.
import { dlopen, ptr } from "bun:ffi";
import { closeSync, constants, readSync, writeFileSync } from "node:fs";

const { symbols } = dlopen("libc.so.6", {
  inotify_init1: { args: ["i32"], returns: "i32" },
  inotify_add_watch: { args: ["i32", "ptr", "u32"], returns: "i32" },
});

export function readCounter(path: string) {
  writeFileSync(path, "");
  const fd = symbols.inotify_init1(constants.O_NONBLOCK | 0x80000); // IN_CLOEXEC
  if (fd < 0) throw Error("cannot open inotify");
  const access = 1, closed = 16; // IN_ACCESS | IN_CLOSE_NOWRITE
  const file = Buffer.from(path + "\0");
  const wd = symbols.inotify_add_watch(fd, ptr(file), access | closed);
  if (wd < 0) { closeSync(fd); throw Error("cannot watch test marker"); }
  const buffer = Buffer.alloc(4096);
  let count = 0, read = false;
  return {
    count() {
      for (;;) {
        let n;
        try { n = readSync(fd, buffer); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EAGAIN") return count;
          throw e;
        }
        // inotify_event has no trailing name when watching a file.
        if (!n || n % 16) throw Error("incomplete read observation");
        for (let i = 0; i < n; i += 16) {
          const mask = buffer.readUInt32LE(i + 4);
          if (buffer.readInt32LE(i) !== wd || (mask !== access && mask !== closed))
            throw Error("unexpected read observation");
          if (mask === access) read = true;
          else {
            if (!read) throw Error("empty read observation");
            read = false;
            count++;
          }
        }
      }
    },
    close: () => closeSync(fd),
  };
}
