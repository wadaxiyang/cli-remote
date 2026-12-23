import { expect, test } from "bun:test";
import { channel, type Reattachment } from "../src/channel";

async function mockAttach(handler: string, input = "", reattachment?: Reattachment) {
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
  const timer = setTimeout(() => child.kill("SIGTERM"), 4000);
  try {
    const done = new Promise<number>((resolve, reject) => {
      child.once("exit", resolve);
      child.once("error", reject);
    });
    if (input) child.stdin!.write(input);
    return { code: await done, output };
  } finally { clearTimeout(timer); }
}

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
