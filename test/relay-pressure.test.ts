import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import { link } from "../src/relay";

test("a saturated relay shares one drain waiter across repeated bursts and frees closed sources", async () => {
  const controller = new AbortController();
  const output = new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) { setImmediate(done); } });
  const mux = link(new PassThrough(), output, Buffer.alloc(32), "center", new PassThrough(),
    controller.signal, () => {}, e => { throw e; });
  const streams = Array.from({ length: 24 }, (_, i) => {
    const stream = new PassThrough();
    mux.forward(i, stream);
    return stream;
  });
  try {
    for (let n = 0; n < 20; n++) {
      for (const stream of streams) stream.write("frame");
      expect(streams.every(s => s.isPaused())).toBe(true);
      expect(output.listenerCount("drain")).toBe(1);
      await new Promise<void>(resolve => output.once("drain", resolve));
      expect(streams.some(s => s.isPaused())).toBe(false);
      expect(output.listenerCount("drain")).toBe(0);
    }
    streams[0].write("last");
    streams[0].destroy();
    await new Promise<void>(resolve => streams[0].once("close", resolve));
    expect(output.listenerCount("drain")).toBe(0);
    streams[1].write("cancel");
    controller.abort();
    expect(output.listenerCount("drain")).toBe(0);
  } finally {
    controller.abort();
    streams.forEach(s => s.destroy());
    output.destroy();
  }
});

test("aborting a link releases drain and close listeners on a blocked RPC destination", () => {
  const controller = new AbortController();
  const wire = new PassThrough();
  const rpc = new PassThrough({ highWaterMark: 1 });
  const key = Buffer.alloc(32);
  const fail = (e: Error) => { throw e; };
  const center = link(new PassThrough(), wire, key, "center", new PassThrough(), controller.signal, () => {}, fail);
  link(wire, new PassThrough(), key, "worker", rpc, controller.signal, () => {}, fail);
  const before = rpc.listenerCount("close");
  center.send({ type: "data", id: 0, data: Buffer.from("blocked").toString("base64") });
  expect(wire.isPaused()).toBe(true);
  expect(rpc.listenerCount("drain")).toBe(1);
  controller.abort();
  expect(rpc.listenerCount("drain")).toBe(0);
  expect(rpc.listenerCount("close")).toBe(before);
});
