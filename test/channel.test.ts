import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { channel, type Reattachment } from "../src/channel";
import { DEFAULT_SPOOL_BYTES } from "../src/wire";
import { until } from "./e2e/transport";

async function mockAttach(handler: string, input = "", reattachment?: Reattachment, deadlineMs = 4000) {
  const command = `
    const send = msg => console.log(JSON.stringify(msg));
    const lines = console[Symbol.asyncIterator]();
    const next = async () => JSON.parse((await lines.next()).value);
    const hello = await next();
    const ok = n => send({ type: "ok", protocol: hello.protocol, in: n });
    const replayed = out => send({ type: "replayed", out, bytes: 0, lingerMs: 1000 });
    const exit = out => send({ type: "exit", code: 0, signal: null, out });
    const fail = () => send({ type: "error", code: "refused", message: "incorrect resume" });
    ${handler}
  `;
  const child = channel({
    reattachment,
    ssh: [process.execPath, "--no-env-file", "-e", command],
    spawn: { argv: ["fixture"], cwd: ".", env: {} }, remoteCommand: "attach",
  });
  let output = "";
  child.stdout!.on("data", data => { output += data; });
  const timer = setTimeout(() => child.kill("SIGTERM"), deadlineMs);
  try {
    const done = new Promise<number>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    if (input) child.stdin!.write(input);
    return { code: await done, output };
  } finally { clearTimeout(timer); }
}

for (const custom of [false, true])
for (const action of ["cancel", "drain"])
test(action + " clears output backpressure on " + (custom ? "a line sink" : "stdout"), async () => {
  const command = `
    const lines = console[Symbol.asyncIterator]();
    const hello = JSON.parse((await lines.next()).value);
    const send = msg => console.log(JSON.stringify(msg));
    send({ type: "ok", protocol: hello.protocol, in: 0 });
    send({ type: "replayed", out: 0, bytes: 0, lingerMs: 1000 });
    send({ type: "out", seq: 1, line: "a".repeat(256 * 1024) });
    const next = await lines.next();
    if (!next.done && JSON.parse(next.value).type === "in") {
      send({ type: "out", seq: 2, line: "last" });
      send({ type: "exit", code: 0, signal: null, out: 2 });
    }
  `;
  const child = channel({
    ssh: [process.execPath, "--no-env-file", "-e", command],
    spawn: { argv: ["fixture"], cwd: ".", env: {} }, remoteCommand: "attach",
  });
  const sink = new PassThrough();
  const target = custom ? sink : child.stdout!;
  let blocked = false;
  if (custom) child.onLine!(line => { blocked = !sink.write(line + "\n"); }, () => blocked ? sink : undefined, () => sink.end());
  try {
    await until("paused output", () => target.listenerCount("drain") > 0);
    expect(target.listenerCount("drain")).toBe(1);
    if (action === "cancel") {
      expect(child.kill("SIGTERM")).toBeTrue();
    } else {
      child.sendLine!("next");
      let output = "";
      for await (const chunk of target) output += chunk;
      expect(output).toBe("a".repeat(256 * 1024) + "\nlast\n");
      expect(child.exitCode).toBe(0);
    }
    expect(target.listenerCount("drain")).toBe(0);
  } finally {
    child.kill("SIGTERM");
    target.destroy();
  }
});

test("an unterminated worker input reaches the bound without ever receiving EOF", async () => {
  // Reuse the same chunk. The parser must count streamed bytes even when
  // no complete input exists and nothing has reached the SSH send queue.
  const child = channel({ ssh: ["/bin/true"], spawn: { argv: ["fixture"], cwd: ".", env: {} } });
  const chunk = Buffer.alloc(1024 * 1024, 97);
  const error = Promise.withResolvers<string>();
  child.once("error", e => error.resolve(e.message));
  try {
    for (let i = 0; i <= DEFAULT_SPOOL_BYTES / chunk.length; ++i) child.stdin!.write(chunk);
    expect(await Promise.race([error.promise, Bun.sleep(500).then(() => "blocked")])).toBe("daemon input line too long");
  } finally { child.kill("SIGTERM"); }
});

test("only an absent previously attached instance allows history recovery", async () => {
  const missing = 'send({type:"error",code:"gone",message:"session not found"})';
  const reconnect = 'if (hello.spawn) { ok(0); replayed(0); } else ';
  for (const [handler, expected] of [
    [missing, false],
    [reconnect + 'send({type:"error",code:"gone",message:"output sequence out of range or trimmed"})', false],
    [reconnect + 'send({type:"error",code:"refused",message:"center identity changed"})', false],
    [reconnect + missing, true],
  ] as const) {
    const state: Reattachment = {};
    expect((await mockAttach(handler + "; process.exit(0);", "", state)).code).toBe(1);
    expect(!!state.missing).toBe(expected);
    expect(state.pending).toBeUndefined();
  }
}, 8000);

test("a clean exit requires both the replay confirmation and the final output cursor", async () => {
  for (const handler of [
    "ok(0); exit(0);",
    "ok(0); replayed(1); exit(1);",
    "ok(0); replayed(0); exit(1);",
    "ok(0); replayed(0); send({type:'out',seq:2,line:'skipped'}); exit(2);",
  ]) {
    expect(await mockAttach(handler)).toEqual({ code: 1, output: "" });
  }
});

test("resume waits for replay, never respawns, and retries only unacknowledged input", async () => {
  const result = await mockAttach(`
    if (hello.out === 0 && hello.spawn) {
      ok(0);
      replayed(0);
      const a = await next(), b = await next();
      if (a.line !== "first" || a.seq !== 1 || b.line !== "second" || b.seq !== 2) fail();
      else {
        send({ type: "ack_in", seq: 1 });
        send({ type: "out", seq: 1, line: "before" });
        // Drop SSH before confirming the second line.
      }
    } else if (hello.out === 1 && !hello.spawn) {
      ok(1);
      send({ type: "out", seq: 2, line: "during" });
      const pending = next();
      if (await Promise.race([pending, Bun.sleep(75)])) fail();
      else {
        replayed(2);
        const b = await pending;
        if (b.seq !== 2 || b.line !== "second") fail();
        else {
          send({ type: "ack_in", seq: 2 });
          exit(2);
        }
      }
    } else fail();
    process.exit(0);
  `, "first\nsecond\n");
  expect(result).toEqual({ code: 0, output: "before\nduring\n" });
}, 6000);

test("an interrupted replay keeps the original instance, input cursor and exact output prefix", async () => {
  const result = await mockAttach(`
    if (!hello.attachKey) fail();
    else if (hello.spawn) {
      ok(0);
      replayed(0);
      const input = await next();
      if (input.seq !== 1 || input.line !== "once") fail();
      else {
        // The input was accepted. Its acknowledgement never reached the worker.
        send({ type: "out", seq: 1, line: "one" });
      }
    } else if (hello.out === 1) {
      ok(1);
      send({ type: "out", seq: 2, line: "two" });
      // Drop the second link before replayed.
    } else if (hello.out === 2) {
      ok(1);
      send({ type: "out", seq: 3, line: "three" });
      replayed(3);
      if (await Promise.race([next(), Bun.sleep(100)])) fail();
      else exit(3);
    } else fail();
    process.exit(0);
  `, "once\n");
  expect(result).toEqual({ code: 0, output: "one\ntwo\nthree\n" });
});

test("invalid cursors and malformed daemon frames stop without releasing queued work", async () => {
  for (const handler of [
    "ok(1); replayed(0); exit(0);",
    "ok(0); replayed(0); send(null); exit(0);",
    "ok(0); replayed(0); send({type:'ack_in',seq:2}); exit(0);",
    "ok(0); replayed(0); send({type:'ack_in',seq:1}); send({type:'ack_in',seq:0}); exit(0);",
  ]) expect((await mockAttach(handler, "one\n")).code).toBe(1);
});

test("one output cursor cannot deliver extra lines or accept an invalid exit", async () => {
  for (const handler of [
    "send({type:'out',seq:1,line:'first\\nsecond'}); exit(1);",
    "send({type:'exit',out:0,code:'0',signal:null});",
    "send({type:'exit',out:0,code:0,signal:'SIGKILL'});",
    "send({type:'stderr',text:{}}); exit(0);",
  ]) expect(await mockAttach("ok(0); replayed(0);" + handler)).toEqual({ code: 1, output: "" });
});

test("a persistent stale attachment stops after four retries without taking over or replacing the session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cr-attach-count-"));
  const file = join(dir, "count");
  const state: Reattachment = {};
  try {
    const result = await mockAttach(`
      import { appendFileSync } from "node:fs";
      if (hello.spawn && hello.out === 0) {
        ok(0);
        replayed(0);
        const input = await next();
        send({ type: "ack_in", seq: input.seq });
        send({ type: "out", seq: 1, line: "confirmed" });
      } else if (!hello.spawn && !hello.steal && hello.out === 1) {
        appendFileSync(${JSON.stringify(file)}, "1");
        send({type:"error",code:"busy",message:"Claude session is already attached"});
      } else fail();
      process.exit(0);
    `, "once\n", state, 16000);
    expect(result).toEqual({ code: 1, output: "confirmed\n" });
    expect(readFileSync(file, "utf8")).toBe("11111");
    expect(state.pending).toBeUndefined();
    expect(state.missing).not.toBeTrue();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 18000);

test("an initial conflict or a non-attachment busy response is final", async () => {
  const busy = (message: string) => 'send({type:"error",code:"busy",message:' + JSON.stringify(message) + '}); process.exit(0);';
  expect((await mockAttach(busy("Claude session is already attached"))).code).toBe(1);
  for (const message of ["session stolen", "Claude launcher update in progress"]) {
    const state: Reattachment = {};
    expect((await mockAttach('if (hello.spawn) { ok(0); replayed(0); process.exit(0); } ' + busy(message), "", state)).code).toBe(1);
    expect(state.pending).toBeUndefined();
    expect(state.missing).not.toBeTrue();
  }
});

for (const large of [false, true]) test("unacknowledged " + (large ? "large" : "small") + " inputs have a bounded send window across reattachment", async () => {
  const window = large ? 1 : 256;
  const lines = Array.from({ length: window + 2 }, (_, n) => (large && n < 2 ? "x".repeat(1024 * 1024) : "") + String(n));
  const result = await mockAttach(`
    const window = ${window};
    ok(hello.spawn ? 0 : window);
    replayed(0);
    if (hello.spawn) {
      for (let i = 1; i <= window; ++i) if ((await next()).seq !== i) { fail(); process.exit(); }
      // Keep the pipe readable, but withhold acknowledgements. The next
      // attachment confirms the accepted prefix and consumes the rest.
      if (await Promise.race([next(), Bun.sleep(150).then(() => null)])) fail();
      else process.exit();
    } else {
      for (let i = window + 1; i <= window + 2; ++i) {
        const msg = await next();
        if (msg.seq !== i || !msg.line.endsWith(String(i - 1))) { fail(); process.exit(); }
        send({type: "ack_in", seq: i});
      }
      exit(0);
    }
  `, lines.join("\n") + "\n");
  expect(result.code).toBe(0);
});
