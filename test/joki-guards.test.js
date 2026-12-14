// Joki Tahap A (QC) — pagar order Joki Sky di jalur order umum (pola heart guards).
// Order Joki (supplier/game joki-sky, termasuk order lama migrasi JKS-…) tidak boleh
// DONE/FAILED/Retry/Proses/Refund/konfirmasi bayar lewat aksi umum.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const ID = "11111111-1111-4111-8111-111111111111";
const PROD = "22222222-2222-4222-8222-222222222222";
const db = makeDb({ orders: [], admin_audit_log: [], products: [] });
const effects = [];
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: { pushOrderToSheet: async (o) => effects.push(`sheet:${o.status}`), fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {} },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const note = (n) => async (o) => effects.push(`${n}:${o.status}`);
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: note("tgPaid"), notifyFulfilled: note("tgDone"), notifyFailed: note("tgFailed"), notifyRefunded: note("tgRefund"),
    notifyAdmin: async () => {}, renderCancelledCard: note("tgCancel"), renderProcessingCard: note("tgProc"),
    buildInvoiceWaUrl: () => "https://wa.me/x", isInternationalPayment: () => false, keepsPaymentMethodOnConfirm: () => true,
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const H = await import("../src/joki/hooks.js");
const { ORDER_ACTIONS, _drainSideEffects } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "test" };

function reset(status, extra = {}) {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "JKS-20261001-ABCDEF", status, supplier: "joki-sky", game_slug: "joki-sky", custom_data: { legacy_record_id: "JK-AAA-011026-0001" }, payment_method: "legacy_qris", total_idr: 45000, ...extra });
  effects.length = 0;
}

test("isJokiOrder / isLegacyJokiOrder / jokiConfirmBlocked", () => {
  assert.equal(H.isJokiOrder({ supplier: "joki-sky" }), true);
  assert.equal(H.isJokiOrder({ game_slug: "joki-sky", supplier: "manual" }), true);
  assert.equal(H.isJokiOrder({ supplier: "manual", game_slug: "joki-mlbb" }), false);
  assert.equal(H.isJokiOrder({ supplier: "heart", game_slug: "heart-sky-service" }), false);
  assert.equal(H.isJokiOrder(null), false);
  assert.equal(H.isLegacyJokiOrder({ supplier: "joki-sky", custom_data: { legacy_record_id: "JK-1" } }), true);
  assert.equal(H.isLegacyJokiOrder({ supplier: "joki-sky", custom_data: {} }), false);
  const live = { supplier: "joki-sky", custom_data: {} };
  assert.equal(H.jokiConfirmBlocked(live, {}), true); // JOKI_ENABLED belum aktif
  assert.equal(H.jokiConfirmBlocked(live, { JOKI_ENABLED: "true" }), false);
  assert.equal(H.jokiConfirmBlocked({ ...live, custom_data: { legacy_record_id: "JK-1" } }, { JOKI_ENABLED: "true" }), true); // order lama selalu
  assert.equal(H.jokiConfirmBlocked({ supplier: "manual", game_slug: "capcut" }, {}), false);
});

test("aksi order umum menolak order Joki & tidak mengubah DB", async () => {
  for (const [action, status] of [["retry", "failed"], ["set_processing", "fulfilling"], ["mark_done", "fulfilling"], ["mark_failed", "fulfilling"], ["refund_do", "done"], ["confirm_paid", "expired"], ["cancel_pending", "pending_payment"]]) {
    reset(status);
    const r = await ORDER_ACTIONS[action](ID, action === "refund_do" ? "manual" : "", actor);
    assert.equal(r.ok, false, action);
    assert.equal(r.status, 409, action);
    assert.equal(r.message, H.JOKI_ONLY_MSG, action);
    assert.equal(db.tables.orders[0].status, status, `${action}: status tidak berubah`);
    assert.equal(db.tables.orders[0].refunded_at, undefined);
  }
  await _drainSideEffects();
  assert.deepEqual(effects, []);
});

test("confirm_paid order Joki web baru: ditolak sampai JOKI_ENABLED=true", async () => {
  reset("pending_payment", { custom_data: {} });
  delete process.env.JOKI_ENABLED;
  assert.equal((await ORDER_ACTIONS.confirm_paid(ID, "", actor)).ok, false);
  process.env.JOKI_ENABLED = "true";
  const r = await ORDER_ACTIONS.confirm_paid(ID, "", actor);
  delete process.env.JOKI_ENABLED;
  assert.equal(r.ok, true);
  assert.equal(db.tables.orders[0].status, "paid");
  // tetap tidak bisa DONE/FAILED dari jalur umum
  assert.equal((await ORDER_ACTIONS.mark_done(ID, "", actor)).message, H.JOKI_ONLY_MSG);
  await _drainSideEffects();
});

test("toggle 'sembunyikan produk' menolak produk Joki", async () => {
  db.tables.products.length = 0;
  db.tables.products.push({ id: PROD, name: "1 Day CR Grey", supplier: "joki-sky", is_available: false, admin_hidden: false });
  const r = await ORDER_ACTIONS.set_product_hidden(PROD, "off", actor);
  assert.deepEqual([r.ok, r.status, r.message], [false, 409, H.JOKI_PRODUCT_MSG]);
  assert.equal(db.tables.products[0].admin_hidden, false);
});
