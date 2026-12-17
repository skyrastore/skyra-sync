import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

mock.module("../src/supabase.js", { namedExports: { supabase: {} } });
mock.module("../src/sheet-sync.js", { namedExports: { pullPricelist: async () => ({}), fetchGifters: async () => ({}) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 0 } });
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async () => ({ success: true }) } });
const { handleOps } = await import("../src/admin-ops.js");

const actor = { user_id: "11111111-1111-4111-8111-111111111111", label: "seinaaru@gmail.com" };
const fresh = () =>
  makeDb({
    gopay_mutations: [{ id: 7, amount_idr: 93188, result: "unmatched", resolved_at: null }],
    orders: [
      { id: "o-exp", order_code: "SKY-20261214-9D01A6", status: "expired", total_idr: 93188 },
      { id: "o-can", order_code: "SKY-X", status: "cancelled", total_idr: 1 },
    ],
    admin_audit_log: [],
  });

test("cocokkan mutasi ke order kedaluwarsa → konfirmasi bayar + tandai beres + audit", async () => {
  const db = fresh();
  const calls = [];
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "sky-20261214-9d01a6" }, actor, { supabase: db, runOrderAction: async (action, id, extra) => { calls.push([action, id, extra]); return { ok: true }; } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(calls, [["confirm_paid", "o-exp", ""]]);
  const m = db.tables.gopay_mutations[0];
  assert.ok(m.resolved_at);
  assert.equal(m.resolved_order_code, "SKY-20261214-9D01A6");
  assert.equal(db.tables.admin_audit_log.at(-1).action, "gopay_resolve");
});

test("tandai beres tanpa order (mis. order WA) → tidak konfirmasi apa pun", async () => {
  const db = fresh();
  let called = 0;
  const r = await handleOps("ops_gopay_resolve", { id: 7, note: "order WA pika" }, actor, { supabase: db, runOrderAction: async () => { called++; return { ok: true }; } });
  assert.equal(r.ok, true);
  assert.equal(called, 0);
  assert.equal(db.tables.gopay_mutations[0].resolved_note, "order WA pika");
});

test("order dibatalkan ditolak, mutasi tetap terbuka", async () => {
  const db = fresh();
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-X" }, actor, { supabase: db, runOrderAction: async () => ({ ok: true }) });
  assert.equal(r.ok, false);
  assert.equal(db.tables.gopay_mutations[0].resolved_at, null);
});

test("nominal beda ≥ Rp1.000 ditolak kecuali dipaksa; mutasi tetap terbuka", async () => {
  const db = fresh();
  db.tables.gopay_mutations[0].amount_idr = 10000;
  let called = 0;
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db, runOrderAction: async () => { called++; return { ok: true }; } });
  assert.equal(r.ok, false);
  assert.equal(called, 0);
  assert.equal(db.tables.gopay_mutations[0].resolved_at, null);
  const r2 = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6", force: true }, actor, { supabase: db, runOrderAction: async () => { called++; return { ok: true }; } });
  assert.equal(r2.ok, true, r2.message);
  assert.equal(called, 1);
});

// Audit 16/12: toleransi ini sengaja — kasus "near" = pembeli bayar tanpa kode unik (0–999).
test("near: bayar tanpa kode unik (selisih < Rp1.000) lolos tanpa paksa; selisih tepat Rp1.000 ditolak", async () => {
  const db = fresh();
  db.tables.gopay_mutations[0].amount_idr = 93000; // total order 93.188 = 93.000 + kode unik 188
  let called = 0;
  const run = async () => { called++; return { ok: true }; };
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db, runOrderAction: run });
  assert.equal(r.ok, true, r.message);
  assert.equal(called, 1);
  const db2 = fresh();
  db2.tables.gopay_mutations[0].amount_idr = 92188;
  const r2 = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db2, runOrderAction: run });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /paksa/);
  assert.equal(called, 1);
});

test("mutasi yang sudah ditangani / auto-cocok ditolak, tidak konfirmasi lagi", async () => {
  const db = fresh();
  let called = 0;
  const cp = async () => { called++; return { ok: true }; };
  assert.equal((await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db, runOrderAction: cp })).ok, true);
  const again = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db, runOrderAction: cp });
  assert.equal(again.ok, false);
  assert.equal(called, 1);
  const db2 = fresh();
  db2.tables.gopay_mutations[0].result = "matched";
  assert.equal((await handleOps("ops_gopay_resolve", { id: 7, note: "x" }, actor, { supabase: db2, runOrderAction: cp })).ok, false);
});

test("konfirmasi gagal → klaim mutasi dilepas lagi", async () => {
  const db = fresh();
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-20261214-9D01A6" }, actor, { supabase: db, runOrderAction: async () => ({ ok: false, message: "x" }) });
  assert.equal(r.ok, false);
  assert.equal(db.tables.gopay_mutations[0].resolved_at, null);
});

// H2 17/12: order yang dibatalkan PEMBELI saat belum dibayar boleh dicocokkan (confirm_paid menerimanya).
test("Mutasi GoPay › cocokkan: order batal-oleh-pembeli diterima, batal oleh admin ditolak", async () => {
  const mk = (audits) => makeDb({
    gopay_mutations: [{ id: 7, amount_idr: 50123, result: "unmatched", resolved_at: null }],
    orders: [{ id: "h1", order_code: "SKY-H1", status: "cancelled", total_idr: 50123, payment_method: "qris_gopay", paid_at: null, refunded_at: null }],
    admin_audit_log: audits,
  });
  const calls = [];
  const run = async (action, id) => { calls.push([action, id]); return { ok: true }; };
  const d1 = mk([{ source: "heart_buyer", action: "heart_buyer_cancel", order_id: "h1", before: { status: "pending_payment" }, after: { status: "cancelled" } }]);
  const r1 = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-H1" }, actor, { supabase: d1, runOrderAction: run });
  assert.equal(r1.ok, true, r1.message);
  assert.deepEqual(calls, [["confirm_paid", "h1"]]);
  assert.equal(d1.tables.gopay_mutations[0].resolved_order_code, "SKY-H1");
  const d2 = mk([]);
  const r2 = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-H1" }, actor, { supabase: d2, runOrderAction: run });
  assert.equal(r2.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(d2.tables.gopay_mutations[0].resolved_at, null);
});
