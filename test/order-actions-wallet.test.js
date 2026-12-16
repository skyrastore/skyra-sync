// Audit 16/12: confirm_paid dari wallet-recovery mempertahankan payment_method 'wallet';
// konfirmasi manual dari panel/bot (extra = string) tetap menulis 'manual' seperti sebelumnya.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const ID = "22222222-2222-4222-8222-222222222222";
const db = makeDb({ orders: [], admin_audit_log: [] });

mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: { pushOrderToSheet: async () => {}, fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {} },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const noop = async () => {};
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: noop, notifyFulfilled: noop, notifyFailed: noop, notifyRefunded: noop, notifyAdmin: noop,
    renderCancelledCard: noop, renderProcessingCard: noop,
    buildInvoiceWaUrl: () => "https://wa.me/x",
    isInternationalPayment: () => false,
    // Sama dengan telegram.js asli: hanya paypal / wise / qris_gopay.
    keepsPaymentMethodOnConfirm: (o) => ["paypal", "wise", "qris_gopay"].includes(String(o?.payment_method || "").toLowerCase()),
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const { ORDER_ACTIONS, _drainSideEffects } = await import("../src/order-actions.js");

function reset() {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "SKY-T-WAL001", status: "pending_payment", game_slug: "capcut", custom_data: {}, payment_method: "wallet" });
}

test("wallet-recovery: { keep_payment_method: true } → paid, metode tetap wallet", async () => {
  reset();
  const r = await ORDER_ACTIONS.confirm_paid(ID, { keep_payment_method: true }, { user_id: null, label: "auto-wallet", source: "wallet_recovery" });
  await _drainSideEffects();
  assert.equal(r.ok, true);
  assert.equal(db.tables.orders[0].status, "paid");
  assert.equal(db.tables.orders[0].payment_method, "wallet");
  assert.equal(db.tables.admin_audit_log.at(-1).source, "wallet_recovery");
});

test("panel/bot (extra string / {} / null) → perilaku lama: metode jadi manual", async () => {
  for (const extra of ["", "keep_payment_method", {}, null]) {
    reset();
    const r = await ORDER_ACTIONS.confirm_paid(ID, extra, { user_id: null, label: "panel" });
    await _drainSideEffects();
    assert.equal(r.ok, true);
    assert.equal(db.tables.orders[0].payment_method, "manual", JSON.stringify(extra));
  }
});
