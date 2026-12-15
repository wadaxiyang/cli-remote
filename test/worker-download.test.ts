import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fetchWorkerRelease } from "../src/distribution/release";
import { codexPackage, runtimeState } from "../src/distribution/runtime";
import { locked, workerDownload } from "../src/distribution/worker-download";

const sha = (data: string | Buffer, algorithm = "sha256") => createHash(algorithm).update(data).digest("hex");

async function isolated(run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "worker-download-"));
  const source = process.env.CLI_REMOTE_DOWNLOAD;
  delete process.env.CLI_REMOTE_DOWNLOAD;
  try { await run(dir); }
  finally {
    if (source !== undefined) process.env.CLI_REMOTE_DOWNLOAD = source;
    else delete process.env.CLI_REMOTE_DOWNLOAD;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("worker uses the center-selected GitHub tag and platform, never latest, and checks both hashes", () => isolated(async dir => {
  const blob = gzipSync("executable");
  const build = { id: randomUUID(), version: "0.1.2", files: { "linux-arm64": sha("executable") }, gzip: { "linux-arm64": sha(blob) } };
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(blob), { preconnect: fetch.preconnect }));
  const dest = join(dir, "worker");
  let retries = 0;
  const download = () => fetchWorkerRelease(build, "linux-arm64", dest, dir, async () => {
    expect(existsSync(dest)).toBeFalse();
    retries++;
  });
  try {
    await download();
    expect(mock.mock.calls[0][0]).toBe("https://github.com/wadaxiyang/cli-remote/releases/download/v0.1.2/cli-remote-linux-arm64.gz");
    expect(readFileSync(dest, "utf8")).toBe("executable");
    expect(retries).toBe(0);
    rmSync(dest);
    build.files["linux-arm64"] = sha("wrong");
    await download();
    expect(retries).toBe(1);
    build.gzip["linux-arm64"] = sha("wrong compressed hash");
    await download();
    expect(retries).toBe(2);
    process.env.CLI_REMOTE_DOWNLOAD = "ssh";
    await download();
    expect(retries).toBe(3);
    expect(mock).toHaveBeenCalledTimes(3);
  } finally { mock.mockRestore(); }
}));

test("resume interrupted npm transfer, restart if Range is ignored and fall back cleanly on errors", () => isolated(async dir => {
  const url = codexPackage("linux-x64").url;
  const file = join(dir, "runtime.part");
  const spec = { url, file, hash: sha("hello", "sha512"), algorithm: "sha512" as const, limit: 10 };
  let response = () => new Response("hel", { headers: { "Content-Length": "5" } });
  const mock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => response(), { preconnect: fetch.preconnect }));
  let offline = true, fallbacks = 0;
  const saved: string[] = [];
  const download = () => workerDownload(spec, async part => { saved.push(readFileSync(part, "utf8")); }, async () => {
    fallbacks++;
    if (offline) throw new Error("SSH unavailable");
  });
  try {
    await expect(download()).rejects.toThrow("SSH unavailable");
    expect(readFileSync(file, "utf8")).toBe("hel");
    offline = false;
    response = () => new Response("lo", { status: 206, headers: { "Content-Range": "bytes 3-4/5" } });
    await download();
    expect(mock.mock.calls[1][1]?.headers).toMatchObject({ Range: "bytes=3-" });
    expect(existsSync(file)).toBeFalse();
    writeFileSync(file, "h");
    response = () => new Response("hello");
    await download();
    expect(saved).toEqual(["hello", "hello"]);
    expect(fallbacks).toBe(1);
    for (const bad of [
      () => new Response("", { status: 503 }),
      () => new Response("wrong"),
      () => new Response("oversized content"),
      () => new Response("lo", { status: 206, headers: { "Content-Range": "bytes 2-3/5" } }),
      () => { throw new Error("offline"); },
    ]) {
      writeFileSync(file, "hel");
      response = bad;
      await download();
      expect(existsSync(file)).toBeFalse();
    }
    expect(fallbacks).toBe(6);
    expect(saved).toHaveLength(2);
  } finally { mock.mockRestore(); }
}));

test("concurrent requests serialize by asset and failed transfers unlock", () => isolated(async dir => {
  const name = join(dir, "a");
  const order: number[] = [];
  await Promise.all([
    locked(name, async () => { order.push(1); await Bun.sleep(50); order.push(2); }),
    locked(name, async () => { order.push(3); }),
  ]);
  expect(order).toEqual([1, 2, 3]);
  await expect(locked(name, async () => { throw new Error("failed"); })).rejects.toThrow();
  expect(await locked(name, async () => "released")).toBe("released");
  expect(await runtimeState(dir)).toBe("missing");
}));
