// Heart Tahap D — baris LPH "HEART WEB" (kolom A–J identik tab HEART lama).
import test from "node:test";
import assert from "node:assert/strict";
import { heartSheetRow, syncHeartSheet } from "../src/heart/sheet.js";

const o = (x = {}) => ({ order_code: "SKY-1", status: "done", paid_at: "2026-12-20T09:00:00Z", total_idr: 20000, payment_method: "qris_gopay", ...x });
const h = (x = {}) => ({ legacy_record_id: null, product_type: "instant", qty: 100, worker_rate_snap: 14000, customer_name: "Ana", price_usd: 2, ...x });

test("HEART WEB: DITERIMA/MODAL/LABA sama aturan tab HEART lama", () => {
  const r = heartSheetRow(o(), h(), "John");
  assert.deepEqual([r.tanggal, r.produk, r.qty, r.bayar, r.harga, r.diterima, r.modal, r.laba, r.status, r.worker], ["2026-12-20", "Heart Instant", 100, "QRIS", 20000, 20000, 14000, 6000, "selesai", "John"]);
  // QRIS > 100rb → potong ceil(0,7%)
  assert.equal(heartSheetRow(o({ total_idr: 115000 }), h({ product_type: "reguler", qty: 1200, worker_rate_snap: 6708 })).diterima, 115000 - 805);
  // PayPal → USD paket × 17.000
  assert.equal(heartSheetRow(o({ payment_method: "paypal" }), h()).diterima, 34000);
  // Event: QTY = hari, modal = heart × snap/100 (= hari × snap lama)
  const ev = heartSheetRow(o({ total_idr: 45000 }), h({ product_type: "event", qty: 700, event_days: 7, worker_rate_snap: 4500 }));
  assert.deepEqual([ev.qty, ev.modal, ev.laba], [7, 31500, 13500]);
  // belum ada worker → modal & laba kosong; batal/refund → 0
  const nw = heartSheetRow(o({ status: "paid" }), h({ worker_rate_snap: null }));
  assert.deepEqual([nw.modal, nw.laba, nw.status], [null, null, "dibayar"]);
  const rf = heartSheetRow(o({ status: "cancelled", refunded_at: "2026-12-21T00:00:00Z" }), h());
  assert.deepEqual([rf.diterima, rf.modal, rf.laba, rf.status], [0, 0, 0, "refund"]);
  // tanggal = tanggal bayar WIB (lewat tengah malam UTC+7)
  assert.equal(heartSheetRow(o({ paid_at: "2026-12-20T18:30:00Z" }), h()).tanggal, "2026-12-21");
  // order migrasi & belum bayar tidak dibukukan (sudah di tab HEART lama)
  assert.equal(heartSheetRow(o(), h({ legacy_record_id: "AAA-1" })), null);
  assert.equal(heartSheetRow(o({ paid_at: null }), h()), null);
});

test("syncHeartSheet: upsert batch ke Apps Script, lewati sandbox & order lama", async () => {
  const q = (data) => {
    const b = { select: () => b, eq: () => b, not: () => b, or: () => b, order: () => b, limit: () => Promise.resolve({ data }), in: () => Promise.resolve({ data: hrows }) };
    return b;
  };
  const orders = [o({ id: "1" }), o({ id: "2", order_code: "HRT-20261001-ABCDEF" })];
  const hrows = [{ ...h(), order_id: "1", worker_id: "w" }, { ...h({ legacy_record_id: "AAA" }), order_id: "2" }];
  const supabase = { from: (t) => (t === "orders" ? q(orders) : t === "heart_orders" ? q(hrows) : { select: () => Promise.resolve({ data: [{ id: "w", name: "John" }] }) }) };
  let body = null;
  const fetchImpl = async (_u, init) => ((body = JSON.parse(init.body)), { json: async () => ({ ok: true, inserted: 1, updated: 0 }) });
  const env = { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "s", DOKU_ENV: "production" };
  const r = await syncHeartSheet({ supabase, fetchImpl, env });
  assert.equal(r.pushed, 1);
  assert.equal(body.action, "upsert_heart_orders");
  assert.deepEqual(body.rows.map((x) => [x.kode, x.worker]), [["SKY-1", "John"]]);
  const s = await syncHeartSheet({ supabase, fetchImpl, env: { ...env, DOKU_ENV: "sandbox" } });
  assert.equal(s.pushed, 0);
});
