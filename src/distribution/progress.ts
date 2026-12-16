// Only stderr is available for UI. Keep the line format consumed by Paseo
// when a caller explicitly requests progress through a pipe.
const mib = (n: number) => (n / 1048576).toFixed(1) + " MiB";

// A CLI process runs one command. Only explicit updates opt into human-readable
// pipe output. Background ACP launches and daemon transfers stay quiet.
let updateOutput = false;

export function updateStages(includeRuntime = false) {
  updateOutput = true;
  const steps = includeRuntime ? ["release", "runtime", "verify", "activate"] : ["release", "verify", "activate"];
  return (step: "release" | "runtime" | "verify" | "activate" | "done", label: string) => {
    const mode = process.env.CLI_REMOTE_PROGRESS;
    if (mode === "0") return;
    if (mode === "1" && !process.stderr.isTTY) {
      if (step !== "done") process.stderr.write("cli-remote: stage " + step + "\n");
      return;
    }
    const index = steps.indexOf(step);
    if (index < 0 && step !== "done") return;
    const width = steps.length * 3;
    const bar = step === "done" ? "=".repeat(width) : ("=".repeat(index * 3) + ">").padEnd(width);
    const position = step === "done" ? "" : `${index + 1}/${steps.length} `;
    process.stderr.write(`cli-remote: [${bar}] ${position}${label}\n`);
  };
}

export function transferLine(size: number, total: number, rate: number, idle: number, elapsed: number,
  done: boolean, columns: number) {
  const percent = total ? (done && size === total ? 100 : Math.min(99, Math.floor(size * 100 / total))) : undefined;
  const status = total ? percent + "% " + mib(size) + "/" + mib(total) : mib(size);
  const speed = mib(rate) + "/s";
  const eta = total && rate && !done && total > size ? " ETA " + Math.ceil((total - size) / rate) + "s" : "";
  if (!columns) return "cli-remote: " + status + " " + speed + eta;

  const waiting = !done && idle >= 2000;
  const detail = waiting ? "waiting " + Math.floor(idle / 1000) + "s" : speed + eta;
  const summary = status + " " + detail;
  const width = Math.min(32, Math.max(5, columns - summary.length - 4));
  const pos = Math.floor(elapsed / 150) % (width - 2);
  const filled = Math.floor(width * (percent ?? 0) / 100);
  const bar = done ? "=".repeat(width) : percent === undefined
    ? " ".repeat(pos) + "==>" + " ".repeat(width - pos - 3)
    : "=".repeat(filled) + ">" + " ".repeat(width - filled - 1);
  const compact = (percent === undefined ? mib(size) : percent + "%") + " " + (waiting ? detail : speed);
  return ("[" + bar + "] " + (width + summary.length + 3 < columns ? summary : compact)).slice(0, columns - 1);
}

export class TransferProgress {
  size = 0;
  total = 0;
  private start = 0;
  private begin = performance.now();
  private last = this.begin;
  private timer: ReturnType<typeof setInterval>;
  private tty = process.stderr.isTTY;
  private showBar = this.tty || (updateOutput && process.env.CLI_REMOTE_PROGRESS !== "1");

  constructor() {
    this.timer = setInterval(() => this.draw(false), this.tty ? 150 : 1000);
    if (this.tty) this.draw(false);
  }

  resume(start: number) {
    this.size = this.start = start;
    this.begin = this.last = performance.now();
  }

  advance(size: number) {
    this.size = size;
    this.last = performance.now();
  }

  private draw(done: boolean) {
    const now = performance.now();
    const elapsed = now - this.begin;
    const idle = now - this.last;
    const rate = !done && idle >= 2000 ? 0 : (this.size - this.start) * 1000 / Math.max(1, elapsed);
    const text = transferLine(this.size, this.total, rate, idle, elapsed, done,
      this.showBar ? process.stderr.columns || 80 : 0);
    if (this.tty) process.stderr.write("\r\x1b[2K" + text + (done ? "\n" : ""));
    else process.stderr.write(text + "\n");
  }

  message(text: string) {
    if (this.tty) process.stderr.write("\r\x1b[2K");
    console.error(text);
  }

  close(success: boolean) {
    clearInterval(this.timer);
    if (success) this.draw(true);
    else if (this.tty) process.stderr.write("\n");
  }
}

export async function withProgress<T>(enabled: boolean, run: (meter?: TransferProgress) => Promise<T>) {
  const mode = process.env.CLI_REMOTE_PROGRESS;
  if (!enabled || mode === "0" || (!process.stderr.isTTY && !updateOutput && mode !== "1")) return run();
  const meter = new TransferProgress();
  let success = false;
  try {
    const result = await run(meter);
    success = true;
    return result;
  } finally { meter.close(success); }
}
