// QC keuangan 14/12/2026 — refund legacy PayPal/Wise, guard modal UniPlay pakai uang yang
// benar-benar dibayar, DITERIMA PayPal (USD sebelum fee × 17.000), fee iPaymu di JOKI WEB,
// modal Joki MLBB dari orders.cost_idr / order_cost_ledger.
// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeDb } from "./fake-db.js";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
process.env.APPS_SCRIPT_URL = "https://script.test/exec";
process.env.APPS_SCRIPT_SECRET = "test-secret";
process.env.IPAYMU_ENV = "production";

const db = makeDb({ orders: [], products: [], settings: [], order_cost_ledger: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const bodies = [];
globalThis.fetch = async (_url, init) => {
  bodies.push(init?.body ? JSON.parse(init.body) : {});
  return { ok: true, status: 200, json: async () => ({ success: true, action: "updated", row: 2, status: "done" }) };
};

const M = await import("../src/money.js");
const { pushOrderToSheet, orderLevelCostIdr } = await import("../src/sheet-sync.js");
const TG = await import("../src/telegram.js");
const HL = await import("../src/heart/logic.js");
const JL = await import("../src/joki/logic.js");
const { jokiSheetRow } = await import("../src/joki/sheet.js");

// ═══ #1 legacy PayPal/Wise non-refundable di semua guard ═══════
test("#1 isInternationalPayment: paypal/wise + legacy_paypal/legacy_wise (telegram, Heart, Joki)", () => {
  for (const m of ["paypal", "wise", "legacy_paypal", "legacy_wise", "PayPal", "LEGACY_WISE"]) {
    assert.equal(TG.isInternationalPayment({ payment_method: m }), true, m);
    assert.equal(HL.isInternationalPayment({ payment_method: m }), true, m);
    assert.equal(JL.isInternational({ payment_method: m }), true, m);
  }
  for (const m of ["qris_gopay", "ipaymu", "wallet", "legacy_qris", "manual", null]) {
    assert.equal(TG.isInternationalPayment({ payment_method: m }), false, String(m));
    assert.equal(HL.isInternationalPayment({ payment_method: m }), false, String(m));
  }
  // Sejak 17/12/2026 guard refund memakai refundMethodBlock (src/money.js): PayPal web boleh,
  // Wise / legacy_wise / legacy_paypal tetap ditolak.
  const oa = fs.readFileSync(new URL("../src/order-actions.js", import.meta.url), "utf8");
  assert.match(oa, /function refundGuard\(order\) \{\n\s+const methodWhy = refundMethodBlock\(order\);/);
  // Heart: refundHeartOrder + refundFull + cancel menolak sebelum antrean dibatalkan
  const ha = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  assert.ok((ha.match(/L\.refundMethodBlock\(/g) || []).length >= 3);
  assert.ok((ha.match(/L\.refundModeBlock\(payOrd, mode\)/g) || []).length >= 2);
  const sql = fs.readFileSync(new URL("../sql/2026121411_refund_order_legacy_intl.sql", import.meta.url), "utf8");
  assert.match(sql, /in \('paypal', 'wise', 'legacy_paypal', 'legacy_wise'\)/);
});

// ═══ #2 guard modal UniPlay ═══════════════════════════════════
test("#2 collectedPerUnitIdr: total setelah voucher − admin fee − kode unik, ÷ qty", () => {
  assert.equal(M.collectedPerUnitIdr({ product_price_idr: 10000, subtotal_idr: 10000, voucher_discount_idr: 3000, total_idr: 7000, qty: 1 }), 7000);
  assert.equal(M.collectedPerUnitIdr({ product_price_idr: 10000, total_idr: 24500, admin_fee_idr: 4500, qty: 2 }), 10000);
  assert.equal(M.collectedPerUnitIdr({ product_price_idr: 10000, total_idr: 10123, payment_meta: { unique_code_idr: 123 }, qty: 1 }), 10000);
  assert.equal(M.collectedPerUnitIdr({ product_price_idr: 10000, total_idr: 0, qty: 1 }), 0); // voucher 100% → guard blokir
  assert.equal(M.collectedPerUnitIdr({ product_price_idr: 9000 }), 9000); // data lama tanpa total
  const src = fs.readFileSync(new URL("../src/fulfill.js", import.meta.url), "utf8");
  assert.match(src, /const sellPrice = collectedPerUnitIdr\(order\);\n\s+if \(denomPrice > sellPrice\) \{/);
  assert.doesNotMatch(src, /Number\(order\.product_price_idr/);
});

// ═══ #3 DITERIMA PayPal & aturan fee ═════════════════════════
test("#3 receivedIdr: PayPal = USD sebelum fee × 17.000; QRIS/VA/wallet sama dengan refund_fee_idr", () => {
  assert.equal(M.receivedIdr({ payment_method: "paypal", total_idr: 412550, payment_meta: { usd_base: 26.62, usd_total: 28.25 } }), Math.round(26.62 * 17000));
  // live SKY-20261212-BFD444: usd_total 28,25 tanpa usd_base → (28,25 − 0,3) / 1,05
  assert.equal(M.receivedIdr({ payment_method: "paypal", total_idr: 412550, payment_meta: { usd_total: 28.25 } }), Math.round(((28.25 - 0.3) / 1.05) * 17000));
  assert.equal(M.receivedIdr({ payment_method: "paypal", total_idr: 412550, payment_meta: { usd_total: 28.25 } }, { paypal_fee_pct: "0", paypal_fee_flat_usd: "0" }), Math.round(((28.25 - 0.3) / 1.05) * 17000), "0/kosong → default seperti web");
  assert.equal(M.receivedIdr({ payment_method: "paypal", total_idr: 50000, payment_meta: {} }), 50000);
  // Heart Sky / Joki Sky: usd_total = USD pricelist tanpa fee → tidak dikurangi
  assert.equal(M.receivedIdr({ game_slug: "heart-sky-service", payment_method: "paypal", total_idr: 31000, payment_meta: { usd_total: 2 } }), 34000);
  assert.equal(M.receivedIdr({ game_slug: "joki-sky", payment_method: "paypal", total_idr: 31000, payment_meta: { usd_total: 2 } }), 34000);
  assert.equal(M.receivedIdr({ payment_method: "paypal", total_idr: 31000, payment_meta: { usd_total: 2 } }, {}, { usdPriced: true }), 34000);
  assert.equal(M.receivedIdr({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 82200 }), 82200 - 411);
  assert.equal(M.receivedIdr({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 101500 }), 101500 - 711);
  assert.equal(M.receivedIdr({ payment_method: "ipaymu", doku_channel: "IPAYMU_VA", total_idr: 24500, admin_fee_idr: 4500 }), 20000);
  assert.equal(M.receivedIdr({ payment_method: "qris_gopay", total_idr: 243853 }), 243853 - 1707);
  assert.equal(M.receivedIdr({ payment_method: "qris_gopay", total_idr: 99999 }), 99999);
  assert.equal(M.receivedIdr({ payment_method: "wallet", total_idr: 1650 }), 1650);
  assert.equal(M.receivedIdr({ payment_method: "wise", total_idr: 435000 }), 435000);
});

const baseOrder = (x = {}) => ({ id: "o1", order_code: "SKY-1", game_slug: "sky-via-id", product_id: null, product_name: "Starry Night Mantle", qty: 1, subtotal_idr: 412550, voucher_discount_idr: 0, total_idr: 412550, admin_fee_idr: 0, status: "done", paid_at: "2026-12-12T10:00:00Z", custom_data: {}, ...x });

test("#3 ORDER WEB: H − (fee_idr + store_fee_idr) = DITERIMA untuk semua metode (PayPal boleh negatif)", async () => {
  db.tables.settings.push({ key: "paypal_fee_pct", value: "0.05" }, { key: "paypal_fee_flat_usd", value: "0.3" });
  const cases = [
    [baseOrder({ payment_method: "paypal", payment_meta: { usd_base: 26.62, usd_total: 28.25 } }), Math.round(26.62 * 17000)],
    [baseOrder({ payment_method: "paypal", payment_meta: { usd_total: 28.25 } }), Math.round(((28.25 - 0.3) / 1.05) * 17000)],
    [baseOrder({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 82200 }), 82200 - 411],
    [baseOrder({ payment_method: "ipaymu", doku_channel: "IPAYMU_VA", total_idr: 24500, admin_fee_idr: 4500 }), 20000],
    [baseOrder({ payment_method: "qris_gopay", total_idr: 243853 }), 243853 - 1707],
    [baseOrder({ payment_method: "wallet", total_idr: 1650 }), 1650],
  ];
  for (const [o, want] of cases) {
    db.tables.orders.length = 0;
    db.tables.orders.push(o);
    bodies.length = 0;
    await pushOrderToSheet({ id: o.id });
    const b = bodies[0]?.order;
    assert.ok(b, o.payment_method);
    // Apps Script: I = (Number(fee_idr)||0) + (Number(store_fee_idr)||0); HITUNG DITERIMA = H − I.
    const I = (Number(b.fee_idr) || 0) + (Number(b.store_fee_idr) || 0);
    assert.equal(b.total_idr - I, want, `${o.payment_method} ${o.doku_channel || ""}`);
    assert.equal(b.diterima_idr, want);
    assert.equal(b.fee_idr, Number(o.admin_fee_idr) || 0, "fee pembeli tetap admin_fee_idr");
  }
  db.tables.settings.length = 0;
});

// ═══ #4 JOKI WEB iPaymu ═══════════════════════════════════════
test("#4 JOKI WEB: iPaymu QRIS 0,5%/0,7%, VA/retail − admin fee (bukan aturan QRIS GoPay)", () => {
  const j = { product_label: "Eden Run", customer_name: "A", worker_id: "w", worker_cost_snap: 10000, queue_status: "done" };
  const o = (x) => ({ order_code: "SKY-J", paid_at: "2026-12-15T02:00:00Z", status: "done", ...x });
  assert.equal(jokiSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 50000 }), j).diterima, 50000 - 250);
  assert.equal(jokiSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 200000 }), j).diterima, 200000 - 1400);
  const va = jokiSheetRow(o({ payment_method: "ipaymu", doku_channel: "IPAYMU_VA", total_idr: 54500, admin_fee_idr: 4500 }), j);
  assert.deepEqual([va.diterima, va.laba, va.bayar], [50000, 40000, "iPaymu"]);
  assert.equal(jokiSheetRow(o({ payment_method: "qris_gopay", total_idr: 50000 }), j).diterima, 50000);
  // PayPal: USD pricelist (usd_base ?? usd_total, tanpa fee) × 17.000
  assert.equal(jokiSheetRow(o({ payment_method: "paypal", total_idr: 31000, payment_meta: { usd_base: 2, usd_total: 2 } }), j).diterima, 34000);
  assert.equal(jokiSheetRow(o({ payment_method: "paypal", total_idr: 31000, payment_meta: { usd_total: 2 } }), j).diterima, 34000);
});

// ═══ #8 modal Joki MLBB ═══════════════════════════════════════
test("#8 Joki MLBB: modal dari order_cost_ledger", async () => {
  const mk = (x) => baseOrder({ id: "jm", game_slug: "joki-mlbb", product_name: "Login Boost: Epic → Legend", payment_method: "qris_gopay", total_idr: 50000, ...x });
  // 1) order_cost_ledger (orders TIDAK punya cost_idr — modal tidak boleh bocor lewat RLS)
  db.tables.orders.length = 0;
  db.tables.orders.push(mk({}));
  db.tables.order_cost_ledger.push({ order_id: "jm", cost_idr: 39500 });
  bodies.length = 0;
  await pushOrderToSheet({ id: "jm" });
  assert.equal(bodies[0].order.cost_idr, 39500);
  // 2) tidak ada di ledger → null (bukan 0), sheet memakai rumusnya sendiri
  db.tables.order_cost_ledger.length = 0;
  assert.equal(await orderLevelCostIdr({ id: "jm" }, db), null);
  // produk biasa tetap dari products.cost_idr × qty
  db.tables.orders.length = 0;
  db.tables.products.push({ id: "p1", cost_idr: 12000 });
  db.tables.orders.push(baseOrder({ id: "u1", game_slug: "roblox-username", product_id: "p1", qty: 2, payment_method: "wallet", total_idr: 26500 }));
  bodies.length = 0;
  await pushOrderToSheet({ id: "u1" });
  assert.equal(bodies[0].order.cost_idr, 24000);
});

// ═══ web: order Saldo dibuat pending sesaat → tanpa kartu "pending" Telegram ═══
test("poller: kartu pending tidak dikirim untuk order wallet", () => {
  const src = fs.readFileSync(new URL("../src/poller.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function pollNewPendingOrders"), src.indexOf("async function pollPaidOrders"));
  assert.match(fn, /\.neq\("payment_method", "wallet"\)/);
  assert.match(fn, /=== "wallet"\) continue;/);
});
