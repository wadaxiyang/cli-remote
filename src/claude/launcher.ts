import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import profile from "../../native/cli-remote-claude.apparmor" with { type: "text" };
import { atomicWrite, centerRoot, digest } from "../distribution/files";
import { defaultLauncher } from "./runtime";

function embeddedPath() {
  const bundle = (globalThis as typeof globalThis & { __claudeLinux?: { path: string; sha256: string } }).__claudeLinux;
  if (!bundle) throw new Error("Use a Lite build or specify an installed --launcher");
  return { ...bundle, destination: join(centerRoot, "launchers", bundle.sha256, "claude") };
}

function admin(args: string[], input?: Buffer) {
  const result = Bun.spawnSync(["/usr/bin/sudo", ...args], {
    stdin: input ?? "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (!result.success) throw new Error("Administrator installation failed");
}

function trustedDirectory(path: string) {
  const st = lstatSync(path);
  if (realpathSync(path) !== path || !st.isDirectory() || st.uid || (st.mode & 0o022)) {
    throw new Error("Expected a root-owned system directory");
  }
}

// Pass verified bytes over stdin. Never apply a userns grant to user-writable files.
export async function installLauncher(system: boolean, apparmor: boolean) {
  const { path, sha256, destination } = embeddedPath();
  const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256 ||
      bytes.readUInt16LE(18) !== (process.arch === "arm64" ? 183 : 62)) throw new Error("Invalid embedded launcher");
  if (!system) {
    const file = lstatSync(destination, { throwIfNoEntry: false });
    if (file?.isFile() && file.uid === process.getuid!() && (file.mode & 0o7777) === 0o700 &&
        file.size === bytes.length && await digest(destination) === sha256) return destination;
    atomicWrite(destination, bytes, 0o700);
    if (await digest(destination) !== sha256) throw new Error("Launcher verification failed");
    return destination;
  }
  for (const dir of ["/usr", "/usr/local"]) trustedDirectory(dir);
  const install = "/usr/bin/install", lib = "/usr/local/libexec";
  if (!lstatSync(lib, { throwIfNoEntry: false })) admin([install, "-d", "-m", "0755", lib]);
  trustedDirectory(lib);
  admin([install, "-T", "-o", "root", "-g", String(process.getgid!()), "-m", "0750", "/dev/stdin", defaultLauncher], bytes);
  if (await digest(defaultLauncher) !== sha256) throw new Error("System launcher verification failed");
  if (apparmor) {
    const file = "/etc/apparmor.d/cli-remote-claude";
    trustedDirectory("/etc/apparmor.d");
    admin([install, "-T", "-o", "root", "-g", "root", "-m", "0644", "/dev/stdin", file], Buffer.from(profile));
    admin(["/usr/sbin/apparmor_parser", "-r", file]);
  }
  return defaultLauncher;
}
