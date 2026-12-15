import { Database } from "bun:sqlite";
import { lstatSync, rmSync } from "node:fs";
import { digest, receive } from "./files";
import { withProgress, type TransferProgress } from "./progress";

// Serialize verification, download and installation for one immutable asset.
// A crashed process releases its SQLite lock, leaving the HTTP prefix resumable.
export async function locked<T>(path: string, run: () => Promise<T>): Promise<T> {
  const db = new Database(path + ".lock");
  try {
    const deadline = Date.now() + 1_600_000;
    for (;;) {
      try { db.exec("BEGIN IMMEDIATE"); break; }
      catch (e) {
        if ((e as { code?: string }).code !== "SQLITE_BUSY" || Date.now() > deadline) throw e;
        await Bun.sleep(200);
      }
    }
    return await run();
  } finally { db.close(); }
}

type Asset = {
  url: string;
  file: string;
  hash: string;
  algorithm: "sha256" | "sha512";
  limit: number;
};

async function official(asset: Asset, progress?: TransferProgress) {
  const { file, url, limit } = asset;
  const partial = lstatSync(file, { throwIfNoEntry: false });
  const offset = partial?.isFile() && partial.size < limit ? partial.size : 0;
  if (partial && !offset) rmSync(file);
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, 600_000);
  let idle = setTimeout(abort, 8000);
  try {
    const response = await fetch(url, {
      headers: { "Accept-Encoding": "identity", ...(offset ? { Range: "bytes=" + offset + "-" } : {}) },
      signal: controller.signal, decompress: false,
    });
    if (!response.body || ![200, 206].includes(response.status)) {
      if (response.status === 416) rmSync(file, { force: true });
      throw new Error("HTTP " + response.status);
    }
    const length = Number(response.headers.get("content-length"));
    let start = 0, total = length;
    if (response.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      if (!offset || !range || Number(range[1]) !== offset || Number(range[2]) + 1 !== Number(range[3]) ||
          Number(range[3]) <= offset || (length && length !== Number(range[3]) - offset)) {
        throw new Error("invalid resume range");
      }
      start = offset;
      total = Number(range[3]);
    } else if (offset) {
      // A server that ignores Range returns the entire object.
      rmSync(file, { force: true });
    }
    if (total > limit) throw new Error("asset too large");
    clearTimeout(idle);
    idle = setTimeout(abort, 15_000);
    await receive(response.body, file, limit, {
      start, total, progress, onData: () => idle.refresh(),
    });
  } finally {
    controller.abort();
    clearTimeout(idle);
    clearTimeout(deadline);
  }
}

// Only bytes come from the public host. Version and hashes are already pinned
// by the center's signed release and the selected binary's embedded lockfile.
export async function workerDownload(asset: Asset, use: (file: string) => Promise<void>, ssh: () => Promise<void>) {
  const source = new URL(asset.url).hostname;
  const name = asset.url.split("/").at(-1);
  if (process.env.CLI_REMOTE_DOWNLOAD !== "ssh") {
    console.error("cli-remote: fetching", name, "from", source);
    try {
      await withProgress(true, progress => official(asset, progress));
      if (await digest(asset.file, asset.algorithm) !== asset.hash) {
        rmSync(asset.file, { force: true });
        throw new Error("checksum mismatch");
      }
      await use(asset.file);
      rmSync(asset.file, { force: true });
      return;
    } catch {
      // Never print arbitrary HTTP errors (they can include redirect URLs).
      console.error("cli-remote:", source, "download or verification failed, falling back to SSH");
    }
  }
  console.error("cli-remote: fetching", name, "over SSH");
  await ssh();
  rmSync(asset.file, { force: true });
}
