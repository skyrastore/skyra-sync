// Parity panel worker Heart ↔ Joki (16/12): kontak utuh tanpa email, reorder/split, pesan worker berbahasa Indonesia.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
process.env.APPS_SCRIPT_URL ||= "http://localhost:1/never";
process.env.APPS_SCRIPT_SECRET ||= "test";

const HL = await import("../src/heart/logic.js");
const JL = await import("../src/joki/logic.js");

test("Joki workerOrderView: kontak utuh WA/IG, email tidak pernah ke worker; reorder_code", () => {
  const base = { order_id: "o1", product_label: "Eden Run", login_method: "gandeng", queue_status: "running", items: [] };
  assert.equal(JL.workerOrderView({ ...base, contact: "081234567890" }, {}).contact, "081234567890");
  assert.equal(JL.workerOrderView({ ...base, contact: "@budi_ig" }, {}).contact, "@budi_ig");
  assert.equal(JL.workerOrderView({ ...base, contact: "cici@example.com" }, { phone: "0812", email: "cici@example.com" }).contact, "0812");
  assert.equal(JL.workerOrderView({ ...base, contact: null }, { email: "cici@example.com" }).contact, null);
  const v = JL.workerOrderView({ ...base, reorder_of: "prev" }, {}, { prevCode: "SKY-OLD1" });
  assert.deepEqual([v.is_reorder, v.reorder_code], [true, "SKY-OLD1"]);
  assert.equal(JL.workerOrderView(base, {}, { prevCode: "X" }).reorder_code, null);
  // notif Telegram tetap dimask
  assert.equal(JL.maskContact("081234567890"), "+62*****890");
});

test("Heart workerOrderView: reorder_code + info split tanpa nama worker lain", () => {
  const h = { order_id: "o1", product_type: "instant", queue_status: "running", qty: 1000, sent: 300, worker_id: "w2", reorder_of: "p1", split_history: [{ from: "Ana", from_id: "w1", to: "Budi", to_id: "w2", my_done: 300, remaining: 700, at: "x" }] };
  const v = HL.workerOrderView(h, { order_code: "ABC" }, new Date(), 15, { prevCode: "OLD1" });
  assert.deepEqual([v.is_reorder, v.reorder_code, v.is_split, v.split_holder, v.split_remaining], [true, "OLD1", true, true, 700]);
  assert.doesNotMatch(JSON.stringify(v), /Ana|w1|split_history/);
  // entri lama (migrasi) tanpa to_id → pemegang sekarang = lanjutan
  assert.deepEqual(HL.workerSplitInfo({ worker_id: "w9", split_history: [{ from: "X", my_done: 5 }] }), { is_split: true, split_holder: true, split_remaining: null });
  assert.deepEqual(HL.workerSplitInfo({ worker_id: "w9", split_history: [] }), { is_split: false, split_holder: false, split_remaining: null });
  assert.equal(HL.workerOrderView({ ...h, reorder_of: null }, {}, new Date(), 15).is_reorder, false);
});

test("Pesan aksi worker Heart & Joki berbahasa Indonesia", () => {
  const heart = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  const joki = fs.readFileSync(new URL("../src/joki/actions.js", import.meta.url), "utf8");
  const jl = fs.readFileSync(new URL("../src/joki/logic.js", import.meta.url), "utf8");
  for (const s of ['"Not yours."', "added!", "Daily limit updated", '"Open" : "Close"', "Order paused", "Order resumed", "auto-paused", "Testing mode:"]) assert.equal(heart.includes(s), false, s);
  for (const s of ['"Completed!"', '"Note sent!"', "Foto uploaded!", '"Invalid."', '"Open" : "Closed"', "Running atau Holiday"]) assert.equal(joki.includes(s), false, s);
  for (const s of ['"Missing fields."', "`Day ${d} sudah ada"]) assert.equal(jl.includes(s), false, s);
  // catatan worker ke pembeli: 300 karakter di keduanya
  assert.match(joki, /String\(p\.note \?\? ""\)\.trim\(\)\.slice\(0, 300\)/);
  assert.match(heart, /String\(p\.note \?\? ""\)\.trim\(\)\.slice\(0, 300\)/);
});
