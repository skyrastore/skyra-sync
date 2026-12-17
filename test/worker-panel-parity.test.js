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

// ── Batch C 17/12 ──
test("C1 financeNoteForWorker: nama worker lain → 'Worker lain', nama sendiri utuh", () => {
  for (const F of [JL.financeNoteForWorker, HL.financeNoteForWorker]) {
    assert.equal(F("Split out 3/7 slot (SKY-1) → Elia", "Bayu", ["Bayu", "Elia"]), "Split out 3/7 slot (SKY-1) → Worker lain");
    assert.equal(F("Resign split-in 2/5 slot (X) ← Nama Tak Dikenal", "Bayu", []), "Resign split-in 2/5 slot (X) ← Worker lain");
    assert.equal(F("Split in 1/2 slot (X) ← Bayu", "Bayu", ["Bayu", "Elia"]), "Split in 1/2 slot (X) ← Bayu");
    // nama sendiri yang memuat nama worker lain tidak rusak; kata lain yang memuat nama tidak ikut
    assert.equal(F("bonus Ana Maria, bukan ana; banana", "Ana Maria", ["Ana", "Ana Maria"]), "bonus Ana Maria, bukan Worker lain; banana");
    assert.equal(F("Payment for December 2026", "Bayu", ["Bayu", "Elia"]), "Payment for December 2026");
    assert.equal(F(null, "Bayu", ["Elia"]), null);
    assert.equal(F("a.b (Elia)", "Bayu", ["E.*", "Elia"]), "a.b (Worker lain)");
  }
});

test("C5 notif Telegram assign: email pembeli tidak pernah ke grup worker (Joki & Heart)", async () => {
  const JN = await import("../src/joki/notify.js");
  const HN = await import("../src/heart/notify.js");
  const j = { customer_name: "Ana", product_label: "Eden Run", login_method: "gandeng" };
  const onlyEmail = JN.buildAssignMessage({ order: { order_code: "S1", email: "cici@example.com" }, j: { ...j, contact: "cici@example.com" } });
  assert.match(onlyEmail, /Contact — —/);
  assert.doesNotMatch(onlyEmail, /@cic|\*\*\*\*om|example/);
  assert.match(JN.buildAssignMessage({ order: { order_code: "S1", phone: "081234567890", email: "cici@example.com" }, j: { ...j, contact: "cici@example.com" } }), /Contact — \+62\*\*\*\*\*890/);
  assert.match(JN.buildAssignMessage({ order: { order_code: "S1" }, j: { ...j, contact: "081234567890" } }), /Contact — \+62\*\*\*\*\*890/);
  const h = { product_type: "instant", qty: 100, customer_name: "Ana", friend_codes: [] };
  const he = HN.buildAssignMessage({ order: { order_code: "H1", email: "cici@example.com" }, heart: { ...h, contact: "cici@example.com" } });
  assert.match(he, /WhatsApp — —/);
  assert.doesNotMatch(he, /example/);
  assert.match(HN.buildAssignMessage({ order: { order_code: "H1", phone: "0812" }, heart: { ...h, contact: "cici@example.com" } }), /WhatsApp — 0812/);
  assert.match(HN.buildAssignMessage({ order: { order_code: "H1" }, heart: { ...h, contact: "62811" } }), /WhatsApp — 62811/);
});

test("QC 17/12: catatan upah — panah di catatan biasa utuh, nama lebih panjang tetap disamarkan, email di tengah kontak dibuang", async () => {
  const J = await import("../src/joki/logic.js");
  const H = await import("../src/heart/logic.js");
  for (const L of [J, H]) {
    const f = L.financeNoteForWorker;
    assert.equal(f("Koreksi 10 → 12 slot", "Ana", ["Budi"]), "Koreksi 10 → 12 slot");
    assert.equal(f("Split out 3/7 slot (JK-1) → Budi", "Ana", ["Ana", "Budi"]), "Split out 3/7 slot (JK-1) → Worker lain");
    assert.equal(f("Split in 3/7 slot (JK-1) ← Sudah Dihapus", "Ana", ["Ana"]), "Split in 3/7 slot (JK-1) ← Worker lain");
    assert.equal(f("bareng Ana Maria", "Ana", ["Ana", "Ana Maria"]), "bareng Worker lain");
    assert.equal(f("bonus Ana dan Rina  Putri", "Ana", ["Rina Putri"]), "bonus Ana dan Worker lain");
    assert.equal(L.workerContact({ contact: "wa 0812 / a@b.com" }, { phone: "0812345" }), "0812345");
    assert.equal(L.workerContact({ contact: "a@b" }, {}), null);
    assert.equal(L.workerContact({ contact: "@igname" }, {}), "@igname");
  }
});
