import { readSync } from "node:fs";

// A failed append or a killed writer may leave a partial JSONL row. Keep
// its bytes intact and separate the next batch in the same append operation.
export function startLine(fd: number, size: number, batch: string) {
  if (!size || !batch) return batch;
  const last = Buffer.alloc(1);
  if (readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("transcript changed during append");
  return last[0] === 10 ? batch : "\n" + batch;
}
