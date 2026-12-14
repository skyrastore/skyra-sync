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
  // PayPal → USD sebelum fee PayPal × 17.000 (payment_meta.usd_base; price_usd paket DIABAIKAN — tidak ikut voucher)
  assert.equal(heartSheetRow(o({ payment_method: "paypal", payment_meta: { usd_base: 1.5, usd_total: 1.88 } }), h({ price_usd: 2 })).diterima, 25500);
  // order lama tanpa usd_base: Heart dihargai USD pricelist TANPA fee → usd_total apa adanya
  assert.equal(heartSheetRow(o({ payment_method: "paypal", payment_meta: { usd_total: 2 } }), h({ price_usd: 3 })).diterima, 34000);
  // tanpa data USD sama sekali → harga
  assert.equal(heartSheetRow(o({ payment_method: "paypal" }), h()).diterima, 20000);
  // iPaymu (defensif, Heart memblok iPaymu): QRIS 0,5% ≤100rb / 0,7% >100rb; VA → − admin fee
  assert.equal(heartSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS" }), h()).diterima, 20000 - 100);
  assert.equal(heartSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 150000 }), h()).diterima, 150000 - 1050);
  const va = heartSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_VA", total_idr: 24500, admin_fee_idr: 4500 }), h());
  assert.deepEqual([va.diterima, va.bayar], [20000, "iPaymu"]);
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

test("HEART WEB Event: MODAL = total upah Event worker (snapshot 70% & Σ kiriman × snap/100)", async () => {
  const L = await import("../src/heart/logic.js");
  for (const [days, daily, price] of [[7, 50, 45000], [14, 50, 85000], [7, 100, 45000]]) {
    const qty = L.rateQty("event", null, days, daily); // event: qty = hari × harian
    const snap = L.rateSnapshot({ mode: "percentage", pct: 70, priceIdr: price, rateQtyHeart: qty });
    // upah worker = Σ kiriman harian × snap/100 (sama dengan wageFor di payroll)
    let wage = 0;
    for (let d = 0; d < days; d++) wage += L.wageFor(daily, snap);
    const r = heartSheetRow(o({ total_idr: price }), h({ product_type: "event", qty, event_days: days, worker_rate_snap: snap }));
    assert.equal(r.qty, days);
    assert.equal(r.modal, Math.round(wage), `${days}h×${daily}`);
    assert.ok(Math.abs(r.modal - price * 0.7) <= days, "≈70% harga");
    assert.equal(r.laba, r.diterima - r.modal);
  }
});
