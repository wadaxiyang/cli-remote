import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { home } from "../platform";
import { rsh } from "../ssh";
import { REMOTE_PATH } from "../wire";

export const targets = {
  "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin",
} as const;
export type Target = keyof typeof targets;
export function target(name = process.platform + "-" + process.arch): Target {
  if (!Object.hasOwn(targets, name)) throw new Error("unsupported target " + name);
  return name as Target;
}

export const dataRoot = join(home, ".local/share/cli-remote");
export const centerRoot = join(home, ".cli-remote");
export const mkdir = (path: string) => mkdirSync(path, { recursive: true, mode: 0o700 });

export function atomicWrite(path: string, data: string) {
  mkdir(dirname(path));
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export async function digest(path: string, algorithm = "sha256") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function sendFile(path: string) {
  await pipeline(createReadStream(path), process.stdout);
}

// A transfer never writes to the active file. Bound the input even if the peer
// emits a login banner, a corrupt archive or an endless stream.
export async function receive(stream: ReadableStream<Uint8Array>, path: string, max: number) {
  let size = 0;
  await pipeline(Readable.from(stream), async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > max) throw new Error("download exceeds size limit");
      yield chunk;
    }
  }, createWriteStream(path, { flags: "wx", mode: 0o600 }));
  if (!size) throw new Error("empty download");
}

export async function download(url: string, path: string, limit: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
  if (!response.ok || !response.body) throw new Error("download failed: HTTP " + response.status);
  await receive(response.body, path, limit);
}

// Only fixed protocol words and validated platform/version/digest strings.
export async function fromCenter(host: string, words: string[], file: string, limit: number, cc = false) {
  if (words.some(word => !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(word))) throw new Error("invalid download request");
  const ssh = rsh(cc);
  if (words[0] === "release" && words.length === 2) ssh.push("-C");
  const proc = Bun.spawn([...ssh, "-o", "BatchMode=yes", "-T", host, `${REMOTE_PATH} exec cli-remoted ${words.join(" ")}`], {
    stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  const timer = setTimeout(() => proc.kill(), limit < 1e6 ? 15_000 : 900_000);
  try {
    await receive(proc.stdout, file, limit);
    if (await proc.exited !== 0) throw new Error("SSH transfer failed");
  } catch (e) {
    proc.kill();
    throw new Error(`Cannot fetch ${words[0]} from ${host}. Check SSH and run cli-remote daemon install on the center. ${(e as Error).message}`);
  } finally { clearTimeout(timer); }
}
