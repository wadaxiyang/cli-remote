import { dlopen, ptr } from "bun:ffi";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit, workspace, write } from "../../src/claude/tools";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cr-save-"));
  const root = join(home, "project");
  mkdirSync(root);
  return { home, root, file: join(root, "target"), ws: workspace(root, join(home, "state")),
    close: () => rmSync(home, { recursive: true, force: true }) };
}

// Limit only our disposable worker. A partial kernel write followed by
// EFBIG must not truncate an existing project file or publish a new one.
for (const op of ["write", "edit", "notebook", "new-write", "new-edit"]) {
  test(op + " leaves project data intact on a short write", () => {
    const lab = fixture();
    const name = op === "notebook" ? "target.ipynb" : "target";
    const path = join(lab.root, name);
    const original = op === "notebook" ? JSON.stringify({ cells: [{ id: "a", cell_type: "code", source: ["original"] }] }) : "original";
    const create = op.startsWith("new-");
    try {
      if (!create) writeFileSync(path, original);
      const child = Bun.spawnSync(["/bin/bash", "-c", 'trap "" XFSZ; ulimit -f 16 || exit 1; exec "$@"', "worker",
        process.execPath, "--no-env-file", "-e", `
          import { write, edit, notebookEdit, workspace } from "./src/claude/tools";
          const op = process.env.OP, file_path = process.env.FILE, content = "x".repeat(1024 * 1024);
          const stash = new Map(), ws = workspace(process.env.HOME + "/project");
          const fn = op === "notebook" ? notebookEdit : op.endsWith("edit") ? edit : write;
          const args = op === "notebook" ? { notebook_path: file_path, cell_id: "a", new_source: content } :
            op.endsWith("edit") ? { file_path, old_string: op === "edit" ? "original" : "", new_string: content } : { file_path, content };
          let code;
          try { await fn(ws, stash).handler(args, { requestId: 5 }); }
          catch (e) { code = e.code; }
          console.log(JSON.stringify({ code, stashed: stash.size }));
        `], { cwd: join(import.meta.dir, "../.."), env: { HOME: lab.home, TMPDIR: lab.home, PATH: process.env.PATH, OP: op, FILE: path } });
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual({ code: "EFBIG", stashed: 0 });
      expect(readdirSync(lab.root)).toEqual(create ? [] : [name]);
      if (!create) {
        expect(statSync(path).size).toBe(original.length);
        expect(readFileSync(path, "utf8")).toBe(original);
      }
    } finally { lab.close(); }
  });
}

test("an edit preserves the symlink, executable bits and the selected target", async () => {
  const lab = fixture();
  try {
    const alias = join(lab.root, "alias");
    writeFileSync(lab.file, "sample");
    chmodSync(lab.file, 0o750);
    symlinkSync("target", alias);
    await edit(lab.ws).handler({ file_path: alias, old_string: "sample", new_string: "edited", replace_all: false }, {});
    expect(lstatSync(alias).isSymbolicLink()).toBeTrue();
    expect(statSync(lab.file).mode & 0o777).toBe(0o750);
    expect(readFileSync(lab.file, "utf8")).toBe("edited");
    expect(readdirSync(lab.root).sort()).toEqual(["alias", "target"]);
  } finally { lab.close(); }
});

for (const kind of ["read-only", "multiple links"]) test("a writable parent cannot replace a file with " + kind, async () => {
  const lab = fixture();
  try {
    writeFileSync(lab.file, "original");
    const other = join(lab.root, "second");
    if (kind === "read-only") chmodSync(lab.file, 0o400);
    else linkSync(lab.file, other);
    await expect(write(lab.ws).handler({ file_path: lab.file, content: "replacement" }, {})).rejects.toThrow();
    expect(readFileSync(lab.file, "utf8")).toBe("original");
    if (existsSync(other)) expect(statSync(other).ino).toBe(statSync(lab.file).ino);
  } finally { lab.close(); }
});

test("replacing a file must not discard extended attributes", async () => {
  const lab = fixture();
  const lib = dlopen("libc.so.6", {
    setxattr: { args: ["ptr", "ptr", "ptr", "usize", "i32"], returns: "i32" },
  });
  try {
    writeFileSync(lab.file, "original");
    const file = Buffer.from(lab.file + "\0"), key = Buffer.from("user.cli-remote\0"), value = Buffer.from("fixture");
    expect(lib.symbols.setxattr(ptr(file), ptr(key), ptr(value), value.length, 0)).toBe(0);
    await expect(write(lab.ws).handler({ file_path: lab.file, content: "edited" }, {})).rejects.toThrow(/attributes/);
    expect(readFileSync(lab.file, "utf8")).toBe("original");
  } finally { lib.close(); lab.close(); }
});

// Pause at the final flush in an isolated process. The production tool has
// no test switches, and another suite cannot see this FileHandle override.
for (const fault of ["cancel", "kill", "replace", "retarget", "create", "move-directory", "flush"]) {
  test("file publication refuses " + fault + " during flush", () => {
    const lab = fixture();
    const isNew = fault === "create" || fault === "move-directory";
    try {
      if (!isNew) writeFileSync(lab.file, "original");
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
        import { writeFileSync, fstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
        import { open } from "node:fs/promises";
        import { revision, save } from "./src/claude/save";
        const { HOME, FAULT } = process.env, dir = HOME + "/project", target = dir + "/target";
        const file = FAULT === "retarget" ? dir + "/alias" : target;
        if (file !== target) symlinkSync("target", file);
        const controller = new AbortController();
        const handle = await open(dir, "r");
        const prototype = Object.getPrototypeOf(handle), sync = prototype.sync;
        await handle.close();
        prototype.sync = async function () {
          await sync.call(this);
          writeFileSync(HOME + "/ready", String(fstatSync(this.fd).nlink));
          switch (FAULT) {
            case "cancel": controller.abort(); break;
            case "kill": process.kill(process.pid, "SIGKILL"); break;
            case "replace":
              writeFileSync(dir + "/peer", "external");
              renameSync(dir + "/peer", target); break;
            case "retarget":
              writeFileSync(dir + "/peer", "external");
              unlinkSync(file); symlinkSync("peer", file); break;
            case "create": writeFileSync(target, "external"); break;
            case "move-directory":
              renameSync(dir, HOME + "/moved");
              mkdirSync(dir);
              writeFileSync(target, "external"); break;
            case "flush": throw Object.assign(new Error("Flush failed"), { code: "EIO" });
          }
        };
        try { await save(file, "internal", await revision(file), () => controller.signal.throwIfAborted()); }
        catch (e) { console.log(e.code ?? e.name); }
      `], { cwd: join(import.meta.dir, "../.."), env: { HOME: lab.home, TMPDIR: lab.home, PATH: process.env.PATH, FAULT: fault } });
      const linkCount = readFileSync(join(lab.home, "ready"), "utf8");
      if (fault === "kill") expect(result.signalCode).toBe("SIGKILL");
      else {
        expect(result.exitCode).toBe(0);
        const error = result.stdout.toString().trim();
        if (fault === "create") expect(error).toBe("EEXIST");
        else if (fault === "flush") expect(error).toBe("EIO");
        else if (fault === "cancel") expect(error).toMatch(/^(AbortError|20)$/);
        else expect(error).toBe("Error");
      }
      expect(readFileSync(lab.file, "utf8")).toBe(isNew || fault === "replace" ? "external" : "original");
      if (fault === "retarget") expect(readFileSync(join(lab.root, "alias"), "utf8")).toBe("external");
      if (fault === "move-directory") expect(readdirSync(join(lab.home, "moved"))).toEqual([]);
      const remaining = readdirSync(lab.root).filter(name => name.endsWith(".tmp"));
      expect(remaining.length).toBe(fault === "kill" && linkCount === "1" ? 1 : 0);
    } finally { lab.close(); }
  });
}
