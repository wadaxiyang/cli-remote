import { setTimeout as delay } from "node:timers/promises";

// Linux can revoke access to /proc/<pid>/fd before the exiting task
// disappears from its parent's children list. Discard the partial snapshot.
// A persistently unreadable process must still fail the run.
export async function readProcessTree<T>(sample: () => T, retry: () => void) {
  try {
    return sample();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
    retry();
    await delay(10);
    return sample();
  }
}
