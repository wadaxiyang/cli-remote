import { resolve } from "node:path";
import { checkWorkerAcp } from "../src/managed/probe";

const backend = process.argv[2];
if (backend !== "grok" && backend !== "dsh") throw new Error("expected grok or dsh");
const version = await checkWorkerAcp(backend, resolve(process.argv[3]));
if (!version || (process.argv[4] && process.argv[4] !== version)) throw new Error("ACP version mismatch");
console.log(backend, "ACP verified", version);
