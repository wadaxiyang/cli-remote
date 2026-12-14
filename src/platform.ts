// Adapted from AkaraChen/cc-remote@95f5d79, MIT (see LICENSE).
import { homedir } from "node:os";

export const home = homedir();
export const selfCmd = () => [process.execPath, "--no-env-file", Bun.main];
