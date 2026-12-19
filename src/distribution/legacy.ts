// v0.1.0 and v0.1.1 parse management commands before checking for updates.
// Up to v0.1.5 both launchers handle transfers without terminal bars.
// Through v0.1.7 the center launcher downloads every architecture on update.
// Through v0.1.10 the worker parses --mode only for Codex before selecting
// the active build. v0.1.8 also lacks the DSH command.
// Through v0.1.11 update and CLI_REMOTE_PIN dispatch predate strict version checks.
// Through v0.1.14 the launcher handles init and rejects codex --direct before selection.
// Through v0.2.1 the launcher runs update without stage bars or default pipe progress.
// Digests are the uncompressed "files" entries in their signed release.json.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { home } from "../platform";
import { atomicWrite, digest } from "./files";

const official = "2fc47a35f6f124243463c8c7327fbbfceb0b208d357b1294f32dc87ae724bdb9";
const legacy = new Set([
  "728460a820833ef659fc074f6e2b84ab937c48e7356cd661437ea2a6de4f46af",
  "0f20aadca9d63d028ca7134b26a7a88b87f490838e6bf4a33d4a6828f440b1d1",
  "cbc70837a41de815eb089cbe115e6bd776f537a09fed88cd1dc6973a0557d90c",
  "a61dcb4b2e65b8f71977da80d030ff59a21fcc4577da3c85813eda2bc680ad29",
]);
export const legacyDigest = (value: string) => legacy.has(value);
// Keep legacyDigest limited to builds that cannot forward the manifest.
const oldLauncher = new Set([
  ...legacy,
  "98b66492ee6f92d97b7ec055db7485b10a34a99fd40ad2bbfd84f157233da3e8",
  "f578e25ee9c8d25d3f74169e4c0f951dfadeed1375a2acc17ab0007967de2cb4",
  "c0b26be13aa5e86ebf73f968d654bd33d9fd47763e4222ca8e684e2011c4be9d",
  "0d4122bebe48127c4996166919159e65948e528991a51b430496819e3bb3552f",
  "402ab42fc64c210de98b42f312d03601459ce74cd05578c2e9f461cca60c32d3",
  "7bedf9b4910cd176de518794765dd93a03ca7a49435f5d79d1d23cb6b06de44e",
  "664793ebdbbd4767101f2b67fe7388bd8970e4cd138874a9e7a98d3ffc7bfca9",
  "eebe508970babdaf5acc028207c85c8fe3da49a57e48d027d188704d5a6471a1",
  "947cc653f9e59b2b14406695920dd963917804ec51475835aadb5f6c9e3d645e",
  "6fa0289a7c53a8932bf09a94ebfb868aa37ac6af4c30e48e64bada1bb1e68a55",
  "114028562bcb125fde6557e752bb97a487f104e0395ba20b56b32948e487a022",
  "9389315719bc7132b6f0531258dbdd85ea054a6ad9b3e582a2eb59e601ecb7c7",
  "9e2c99eea4b01c66b7af293b2a51ed32809d0527f3ef1bc0ffc636295c66d508",
  "f3b1a5bd0a3e2bf8fe3d7921576e18d1f6ca17dd4eb261457314ab13053ef596",
  "71f3e5834d18176ad582357f7709ae97c670670c5a4c144eeeef7f66acc32d4d",
  "1a2c66408df52f923dad1d1e0edd8215b5c615c39594a64e8c1eb7cc5d0f47d9",
  "a41f2f5019658c27b5c5f613c75f90f888e0e3812f40f5da63d0cd426efd1723",
  "c87b4509625915502321467e1c18f28e099b6d5b9bc528b920901f6729138ddd",
  "4138aa0ee43393da0e0f6cc9fc62ee61b2bd9d7116d9093685681b861fc3b52d",
  "59ab7309db409458d333b53ebc6477b6def85cbb4b66e4d22727277a51fc7ef2",
  "1cd7eaf8c1955a1a59e8a46e4fac0152bf0f44842db5d8955630818c50b1c210",
  "de84ff0e939db2c2ef817b32e82b6516a593fc7993d35c2c3ea784dc71174136",
  "896e1e613e33b8dd5bf4d4d60803b408c8f9b2fb25a18566b9a936892cd7a629",
  "7522a92576f7b1d636340564ca2121650e8ad1ab0047ee04d3e67554fd148d61",
  "6faad23aaf507eca98db7c83c1a1be73f0e9ba972ed943b62b9c9749e54a5360",
  "a0cc695bb5c07d9a871534c05406fef085f2e0a5ebee49ca1a03b15c9586efd3",
  "c95a58d55be90c91d303780767677a08155d62dffdcfd9d8212909ab860ee44f",
  "9f00420f3189f1a89728950587a18dd6de4d5461a04b3af39a6947d46dc8e559",
  "e41ced95db69f9b5aa9f5a497bc057f5892eda2cced3b161900494505c694cea",
  "8f8f4847bde702864f64ad755ecfabfad45f8a3b8360d303245ccd20d6c897fe",
  // Last launchers without automatic synchronization on both roles.
  "663e8a4a98de08b7d2cdaec65dd4e406833580288b4820f710c5bbb7072f36e2",
  "6f457244f9f3c0bc1105f7d7d2079060dc53abc568c1752ba3cf5c1597810fde",
  "d99d4503f0212b10b6cb26f5e0139c6a3b1c0d445fc54ad9a0f8306533769117",
  "9ab051ce889df4316a1c83767fe44d0dafb8d49d7b6758ae23a281917714a66d",
  "e7ea7392494dc41015f1b38c34700c3cea431fdce0354263edf27fb132a61056",
  "a66b6e168ade243668c5f88ef933d470b28dc057f79f6e4ca8bcd85368ec112a",
]);
export const launcher = join(home, ".local/bin/cli-remote");
const regular = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile();

export async function legacyLauncher(key: string) {
  if (createHash("sha256").update(key).digest("hex") !== official || !regular(launcher)) return;
  const hash = await digest(launcher);
  return oldLauncher.has(hash) ? hash : undefined;
}

async function verifiedOriginal(root: string) {
  const path = join(root, "original");
  const receipt = path + ".sha256";
  if (!existsSync(path)) {
    if (existsSync(receipt)) throw new Error("original launcher missing");
    return;
  }
  if (!regular(path)) throw new Error("original launcher damaged");
  const hash = await digest(path);
  if (!oldLauncher.has(hash)) {
    const info = lstatSync(receipt, { throwIfNoEntry: false });
    if (!info?.isFile() || info.uid !== process.getuid!() || info.mode & 0o077 ||
        info.size !== 64 || readFileSync(receipt, "utf8") !== hash) throw new Error("original launcher damaged");
  }
  return { path, hash };
}

export async function originalLauncher(root: string) {
  return (await verifiedOriginal(root))?.path;
}

// The first installation can be an offline copy without a release manifest.
// Pin only the running default executable, or a verified pre-migration build.
// Workers do this before execve, while /proc/self/exe still identifies it.
export async function saveOriginal(root: string, legacy?: string) {
  const original = join(root, "original");
  if (existsSync(original) || !regular(launcher)) return;
  if (existsSync(original + ".sha256")) throw new Error("original launcher missing");
  if (!legacy && (process.execPath !== launcher || !sameFile(launcher, "/proc/self/exe"))) return;
  const tmp = mkdtempSync(join(root, ".upgrade-"));
  try {
    const file = join(tmp, "original");
    const expected = legacy ?? await digest("/proc/self/exe");
    copyFileSync(launcher, file);
    if (await digest(file) !== expected) throw new Error("launcher changed during backup");
    chmodSync(file, 0o700);
    if (!oldLauncher.has(expected)) atomicWrite(original + ".sha256", expected);
    renameSync(file, original);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function sameFile(a: string, b: string) {
  const left = lstatSync(a, { bigint: true }), right = statSync(b, { bigint: true });
  return left.isFile() && left.dev === right.dev && left.ino === right.ino;
}

// Stage a separate inode. Corrupting or pruning a cache must never damage the
// launcher. The caller holds the selection lock until both renames complete.
export async function withLauncher(root: string, key: string, previous: string[], next: string | undefined,
    activate: (swap: () => void) => Promise<void>) {
  const skip = () => activate(() => {});
  if (!regular(launcher)) return skip();
  const current = await digest(launcher);
  if (current === next) return skip();
  const legacy = createHash("sha256").update(key).digest("hex") === official && oldLauncher.has(current);
  if (next) await saveOriginal(root, legacy ? current : undefined);
  const self = process.execPath === launcher && sameFile(launcher, "/proc/self/exe");
  const managed = legacy || self || previous.includes(current);
  const original = !next || !managed ? await verifiedOriginal(root) : undefined;
  if (!managed && current !== original?.hash) return skip();
  const candidate = next ? { path: join(root, next), hash: next } : original;
  if (!candidate || current === candidate.hash) return skip();
  const tmp = mkdtempSync(join(dirname(launcher), ".upgrade-"));
  const file = join(tmp, "next"), backup = join(tmp, "before");
  let switched = false;
  try {
    copyFileSync(candidate.path, file);
    if (await digest(file) !== candidate.hash) throw new Error("launcher SHA-256 mismatch");
    chmodSync(file, 0o755);
    linkSync(launcher, backup);
    if (!regular(backup) || await digest(backup) !== current) throw new Error("launcher changed during update");
    await activate(() => {
      if (!sameFile(launcher, backup)) throw new Error("launcher changed during update");
      renameSync(file, launcher);
      switched = true;
    });
  } catch (error) {
    if (switched) renameSync(backup, launcher);
    throw error;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
