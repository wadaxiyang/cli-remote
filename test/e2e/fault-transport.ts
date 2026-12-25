// Test-only SSH wrapper. The only process we can signal is our own child.
// The channel reconnects normally while the fixture can hold the link offline.
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createLineParser, readLine } from "../../src/wire";

const file = (name: string) => join(process.argv[2]!, name);
const [command, ...args] = process.argv.slice(3);
if (existsSync(file("unreachable"))) {
  if (args.at(-1)?.includes("exec cli-remoted kill ")) writeFileSync(file("cleanup-failed"), "");
  process.exit(255);
}
const attach = args.at(-1)?.endsWith("cli-remoted attach");
if (attach && existsSync(file("attempts"))) appendFileSync(file("attempts"), ".");
if (attach && existsSync(file("offline"))) process.exit(255);
const split = attach && existsSync(file("split-enabled"));
const handshake = attach && existsSync(file("handshake"));
const cursors = attach && existsSync(file("cursors"));
const projectOnly = attach && existsSync(file("project-only"));
let project = !projectOnly;
const child = spawn(command!, args, { stdio: [split || cursors || projectOnly ? "pipe" : "inherit", handshake || cursors ? "pipe" : "inherit", "inherit"] });
if (attach) writeFileSync(file("attach.pid"), String(child.pid));
// Only the soak creates this directory. Empty files let its process sampler
// distinguish a live helper from a second project tunnel without argv or data.
let marker: string | undefined;
function role(name: "worker" | "helper") {
  if (!child.pid || !existsSync(file("ssh-roles"))) return;
  marker = file("ssh-roles/" + child.pid + "." + name);
  writeFileSync(marker, "");
}
if (attach && !projectOnly) role("worker");
const stop = () => child.kill("SIGTERM");
process.once("SIGTERM", stop);
child.once("error", () => process.exit(255));
child.once("exit", code => {
  if (marker) rmSync(marker, { force: true });
  process.exit(code ?? 255);
});
if (projectOnly) {
  // The auth helper uses the same SSH command but never registers a
  // worker. Select the project from the first envelope, without persisting
  // the contents of that envelope or inspecting subsequent frames.
  child.stdin!.on("error", stop);
  readLine(process.stdin, (line, rest) => {
    if (line === null) return child.stdin!.end();
    try {
      const hello = JSON.parse(line);
      project = hello.type === "hello" && typeof hello.worker?.id === "string";
      if (hello.type === "hello") role(project ? "worker" : "helper");
    } catch { /* Let the daemon reject an invalid header. */ }
    child.stdin!.write(line + "\n");
    if (rest.length) child.stdin!.write(rest);
    process.stdin.pipe(child.stdin!);
  });
}
if (cursors) {
  // This fixture only reads envelope types and numeric cursors. Never write
  // protocol bodies, arguments, secrets or decrypted results to disk.
  let stopped = false;
  const incoming = createLineParser(line => {
    if (stopped) return;
    const input = /^\{"type":"in","seq":(\d+),/.exec(line);
    if (input) appendFileSync(file("cursors"), input[1] + "\n");
    child.stdin!.write(line + "\n");
  });
  const outgoing = createLineParser(line => {
    if (stopped) return;
    if (line.startsWith('{"type":"ack_in",') && existsSync(file("lose-ack")) && existsSync(file("project/executions"))) {
      rmSync(file("lose-ack"));
      writeFileSync(file("lose-prefix"), "");
    } else if (line.startsWith('{"type":"out",') && existsSync(file("lose-prefix"))) {
      rmSync(file("lose-prefix"));
      writeFileSync(file("lose-trailer"), "");
      stopped = true;
      process.stdout.write(line + "\n", stop);
      return;
    } else if (line.startsWith('{"type":"replayed",') && existsSync(file("lose-trailer"))) {
      rmSync(file("lose-trailer"));
      writeFileSync(file("lost-all"), "");
    } else {
      process.stdout.write(line + "\n");
      return;
    }
    stopped = true;
    stop();
  });
  child.stdin!.on("error", stop);
  process.stdin.on("end", () => child.stdin!.end()).on("data", incoming.push);
  child.stdout!.on("data", outgoing.push);
}
if (handshake) {
  // Lose the first response only after the daemon has created the instance.
  child.stdout!.once("data", () => {
    rmSync(file("handshake"));
    stop();
  });
}
if (split) {
  // Only the mock tool result has a frame this large. Break the line after
  // a prefix, without decrypting, recording or injecting protocol payloads.
  let bytes = 0;
  child.stdin!.on("error", stop);
  process.stdin.on("end", () => child.stdin!.end()).on("data", (chunk: Buffer) => {
    if (existsSync(file("hold-result"))) {
      process.stdin.pause();
      writeFileSync(file("held"), "");
      return;
    }
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10) bytes = 0;
      else if (++bytes === 8192 && existsSync(file("split"))) {
        process.stdin.pause();
        child.stdin!.write(chunk.subarray(0, i + 1), () => {
          rmSync(file("split"));
          stop();
        });
        return;
      }
    }
    child.stdin!.write(chunk);
  });
}
if (attach) setInterval(() => {
  const selected = file("cut." + child.pid);
  const request = existsSync(selected) ? selected : project ? file("cut") : undefined;
  if (request && existsSync(request)) {
    stop();
    rmSync(request, { force: true });
  }
}, 15);
