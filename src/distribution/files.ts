import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { home } from "../platform";
import { rsh } from "../ssh";
import { createLineParser, REMOTE_PATH } from "../wire";
import { withProgress, type TransferProgress } from "./progress";

export const targets = {
  "linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl",
} as const;
export type Target = keyof typeof targets;
export function target(name = process.platform + "-" + process.arch): Target {
  if (!Object.hasOwn(targets, name)) throw new Error("unsupported target " + name);
  return name as Target;
}

export const dataRoot = join(home, ".local/share/cli-remote");
export const centerRoot = join(home, ".cli-remote");
export const mkdir = (path: string) => mkdirSync(path, { recursive: true, mode: 0o700 });

export function atomicWrite(path: string, data: string | Uint8Array, mode = 0o600) {
  mkdir(dirname(path));
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, data, { mode, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export async function digest(path: string, algorithm = "sha256") {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function sendFile(path: string) {
  // Opt in per transfer. Older peers still exchange exactly the same bytes.
  if (process.env.CLI_REMOTE_REPORT_SIZE === "1") console.error("cli-remote: transfer-size", statSync(path).size);
  await pipeline(createReadStream(path), process.stdout);
}

// A transfer never writes to the active file. Bound the input even if the peer
// emits a login banner, a corrupt archive or an endless stream.
export async function receive(stream: ReadableStream<Uint8Array>, path: string, max: number,
  options: { start?: number; total?: number; progress?: TransferProgress; onData?: () => void } = {}) {
  const { start = 0, total } = options;
  let size = start;
  if (options.progress) {
    options.progress.resume(start);
    if (total) options.progress.total = total;
  }
  await pipeline(Readable.from(stream), async function* (chunks) {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > max || (total && size > total)) throw new Error("download exceeds size limit");
      options.onData?.();
      options.progress?.advance(size);
      yield chunk;
    }
  }, createWriteStream(path, { flags: start ? "a" : "wx", mode: 0o600 }));
  if (size === start) throw new Error("empty download");
  if (total && size !== total) throw new Error("truncated download");
  return size;
}

export async function download(url: string, path: string, limit: number) {
  const large = limit >= 1e6;
  await withProgress(large, async progress => {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(600_000), headers: { "Accept-Encoding": "identity" }, decompress: false,
    });
    if (!response.ok || !response.body) throw new Error("download failed: HTTP " + response.status);
    const total = Number(response.headers.get("content-length"));
    await receive(response.body, path, limit, { progress, total });
  });
}

// Only fixed protocol words and validated platform/version/digest strings.
export async function fromCenter(host: string, words: string[], file: string, limit: number, cc = false) {
  if (words.some(word => !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(word))) throw new Error("invalid download request");
  const ssh = rsh(cc);
  if (words[0] === "release" && words.length === 2) ssh.push("-C");
  await withProgress(limit >= 1e6, async progress => {
    const report = progress ? "CLI_REMOTE_REPORT_SIZE=1 " : "";
    const proc = Bun.spawn([...ssh, "-o", "BatchMode=yes", "-T", host, `${REMOTE_PATH} ${report}exec cli-remoted ${words.join(" ")}`], {
      stdin: "ignore", stdout: "pipe", stderr: progress ? "pipe" : "inherit",
    });
    const timer = setTimeout(() => proc.kill(), limit < 1e6 ? 15_000 : 900_000);
    try {
      const [, , status] = await Promise.all([
        receive(proc.stdout, file, limit, { progress }),
        progress && proc.stderr && readDiagnostics(proc.stderr, progress, limit),
        proc.exited,
      ]);
      if (status !== 0) throw new Error("SSH transfer failed");
    } catch (e) {
      proc.kill();
      throw new Error(`Cannot fetch ${words[0]} from ${host}. Check SSH and run cli-remote init center on the center. ${(e as Error).message}`);
    } finally { clearTimeout(timer); }
  });
}

// The optional size is a display hint only. The transfer limit and file
// verification are independent, including when an older center omits it.
async function readDiagnostics(stream: ReadableStream<Uint8Array>, progress: TransferProgress, limit: number) {
  const parser = createLineParser(line => {
    const size = /^cli-remote: transfer-size ([1-9]\d{0,9})$/.exec(line);
    if (!size) progress.message(line);
    else if (+size[1] <= limit) progress.total = +size[1];
  }, err => { throw err; }, 64 * 1024);
  for await (const chunk of stream) parser.push(chunk);
  parser.flush();
}
