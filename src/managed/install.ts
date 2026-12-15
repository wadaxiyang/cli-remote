import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Backend } from "../backends";
import { parseVersion, workerCodex } from "../compatibility";
import { atomicWrite, digest, mkdir } from "../distribution/files";
import { unpackCodex } from "../distribution/runtime";
import { command, current, store } from "./paths";
import { fetchFile, type Package } from "./catalog";
import { checkWorkerAcp } from "./probe";

export async function probe(backend: Backend, bin: string, version: string) {
  const home = mkdtempSync(join(tmpdir(), "cli-remote-probe-"));
  try {
    function run(args: string[]) {
      const result = Bun.spawnSync([bin, ...args], { cwd: home, env: { HOME: home, PATH: process.env.PATH, DISABLE_AUTOUPDATER: "1" },
        timeout: 20000, maxBuffer: 1024 * 1024 });
      if (!result.success) throw new Error(backend + " probe failed");
      return result.stdout.toString();
    }
    if (parseVersion(run(["--version"])) !== version) throw new Error(backend + " binary version mismatch");
    if (backend === "codex") {
      if (version !== workerCodex || !run(["app-server", "--help"]).includes("--stdio")) throw new Error("incompatible Codex App Server");
    } else if (backend === "cc") {
      const help = run(["--help"]);
      if (!["--input-format", "--output-format", "--permission-mode"].every(flag => help.includes(flag))) throw new Error("Claude Code missing SDK flags");
    } else if (await checkWorkerAcp(backend, bin) !== version) throw new Error("ACP version mismatch");
  } finally { rmSync(home, { recursive: true, force: true }); }
}

export async function unpack(backend: Backend, archive: string, tmp: string) {
  if (backend === "codex") return unpackCodex(archive, tmp);
  const dir = join(tmp, "install");
  mkdir(join(dir, "bin"));
  const bin = join(dir, "bin", command(backend));
  if (backend === "grok") renameSync(archive, bin);
  else {
    await new Bun.Archive(await Bun.file(archive).bytes()).extract(dir);
    if (backend === "cc") renameSync(join(dir, "package/claude"), bin);
    else {
      chmodSync(join(dir, "node"), 0o700);
      atomicWrite(bin, `#!/bin/sh
root="\${0%/bin/dsh}"
exec "$root/node" "$root/app/node_modules/@deepseek-ai/dsh/lib/bin.js" "$@"
`, 0o700);
    }
  }
  chmodSync(bin, 0o700);
  return dir;
}

export function activate(backend: Backend, version: string) {
  const dir = store(backend), old = current(backend) ?? "system";
  if (old === version) return;
  const tmp = mkdtempSync(join(dir, ".install-"));
  try {
    const link = join(dir, "current");
    atomicWrite(join(dir, "previous"), old);
    if (version === "system") rmSync(link);
    else {
      symlinkSync(version, join(tmp, "next"));
      renameSync(join(tmp, "next"), link);
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export async function install(spec: Package, from?: string) {
  const { backend, version } = spec;
  const dir = store(backend), dest = join(dir, version);
  const tmp = mkdtempSync(join(dir, ".install-"));
  try {
    if (existsSync(dest)) {
      if (readFileSync(join(dest, ".managed"), "utf8") !== spec.hash) throw new Error("managed package differs from catalog");
      await probe(backend, join(dest, "bin", command(backend)), version);
    } else {
      const file = join(tmp, spec.name);
      console.error("cli-remote: downloading", spec.name);
      await fetchFile(from, spec.url, file, 512 * 1024 * 1024);
      if (await digest(file, spec.algorithm) !== spec.hash) throw new Error("CLI package checksum mismatch");
      const extracted = await unpack(backend, file, tmp);
      await probe(backend, join(extracted, "bin", command(backend)), version);
      atomicWrite(join(extracted, ".managed"), spec.hash);
      renameSync(extracted, dest);
    }
    activate(backend, version);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
