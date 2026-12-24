import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
const { readBody, MAX_REQUEST_BYTES } = await import("../src/read-body.js");

const fake = () => Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true; } });

test("readBody: body normal utuh, body raksasa ditolak dan koneksi diputus", async () => {
  const ok = fake();
  const p = readBody(ok);
  ok.emit("data", Buffer.from('{"a":')); ok.emit("data", Buffer.from("1}")); ok.emit("end");
  assert.equal(await p, '{"a":1}');

  const big = fake();
  const q = readBody(big);
  const rejected = assert.rejects(q, (e) => e.code === 413);
  big.emit("data", Buffer.alloc(MAX_REQUEST_BYTES)); big.emit("data", Buffer.from("x"));
  await rejected;
  assert.equal(big.destroyed, true);
});
