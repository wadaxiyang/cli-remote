import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import profile from "../../native/cli-remote-claude.apparmor" with { type: "text" };
import { atomicWrite, centerRoot, digest } from "../distribution/files";
import { defaultLauncher } from "./runtime";

export type Launcher = { bytes: Buffer; sha256: string };

export function checkedLauncher(bytes: Buffer, sha256: string): Launcher {
  if (bytes.length < 20 || bytes.length > 8 * 1024 * 1024 || bytes.readUInt32BE(0) !== 0x7f454c46 ||
      bytes.readUInt16LE(18) !== (process.arch === "arm64" ? 183 : 62) ||
      createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Invalid embedded launcher");
  return { bytes, sha256 };
}

const bundle = () => (globalThis as typeof globalThis & {
  __claudeLinux?: { path: string; sha256: string };
}).__claudeLinux;
export const embeddedHash = () => bundle()?.sha256;

export async function embeddedLauncher() {
  const file = bundle();
  if (!file) throw new Error("Use a Lite build or specify an installed --launcher");
  return checkedLauncher(Buffer.from(await Bun.file(file.path).arrayBuffer()), file.sha256);
}

function admin(args: string[], input?: Buffer, interactive = true) {
  const result = Bun.spawnSync(["/usr/bin/sudo", ...(interactive ? [] : ["-n"]), ...args], {
    stdin: input ?? "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (!result.success) throw new Error("Claude launcher installation failed. Check sudo permissions and retry in a terminal");
}

function trustedDirectory(path: string) {
  const st = lstatSync(path);
  if (realpathSync(path) !== path || !st.isDirectory() || st.uid || (st.mode & 0o022)) {
    throw new Error("Expected a root-owned system directory");
  }
}

export function userLauncher(root: string, hash: string) {
  return join(root, "launchers", hash, "claude");
}

export async function installUserLauncher(root: string, { bytes, sha256 }: Launcher) {
  const destination = userLauncher(root, sha256);
  const dir = dirname(destination);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw new Error("Unsafe Claude launcher directory");
  const file = lstatSync(destination, { throwIfNoEntry: false });
  if (file?.isFile() && file.uid === process.getuid!() && (file.mode & 0o7777) === 0o700 &&
      file.size === bytes.length && await digest(destination) === sha256) return destination;
  atomicWrite(destination, bytes, 0o700);
  if (await digest(destination) !== sha256) throw new Error("Launcher verification failed");
  return destination;
}

// Keep the path with the AppArmor grant root-owned, including during a switch.
// Never execute sudo on the Lite binary or on a user-writable script.
export async function replaceSystemLauncher(bytes: Buffer | undefined, interactive: boolean) {
  for (const dir of ["/usr", "/usr/local"]) trustedDirectory(dir);
  const install = "/usr/bin/install", lib = dirname(defaultLauncher);
  if (!lstatSync(lib, { throwIfNoEntry: false })) admin([install, "-d", "-m", "0755", lib], undefined, interactive);
  trustedDirectory(lib);
  if (!bytes) return admin(["/usr/bin/rm", "-f", "--", defaultLauncher], undefined, interactive);
  const tmp = join(lib, ".cli-remote-claude-" + randomUUID());
  try {
    admin([install, "-T", "-o", "root", "-g", String(process.getgid!()), "-m", "0750", "/dev/stdin", tmp], bytes, interactive);
    if (await digest(tmp) !== createHash("sha256").update(bytes).digest("hex")) throw Error("System launcher verification failed");
    admin(["/usr/bin/mv", "-fT", "--", tmp, defaultLauncher], undefined, interactive);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) admin(["/usr/bin/rm", "-f", "--", tmp], undefined, interactive);
  }
}

export async function installLauncher(system: boolean, apparmor: boolean) {
  const image = await embeddedLauncher();
  if (!system) return installUserLauncher(centerRoot, image);
  await replaceSystemLauncher(image.bytes, true);
  if (await digest(defaultLauncher) !== image.sha256) throw new Error("System launcher verification failed");
  if (apparmor) {
    const file = "/etc/apparmor.d/cli-remote-claude";
    trustedDirectory("/etc/apparmor.d");
    admin(["/usr/bin/install", "-T", "-o", "root", "-g", "root", "-m", "0644", "/dev/stdin", file], Buffer.from(profile));
    admin(["/usr/sbin/apparmor_parser", "-r", file]);
  }
  return defaultLauncher;
}
