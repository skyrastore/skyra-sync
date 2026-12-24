// Aksi panel pada order manual: tanpa Telegram/notif, sheet tetap diperbarui
// (dialihkan ke ORDER BY MANUAL), dan order lama hasil impor = read-only.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const ID = "22222222-2222-4222-8222-222222222222";
const db = makeDb({ orders: [], admin_audit_log: [] });
const calls = [];
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: {
    pushOrderToSheet: async (o) => { calls.push(`sheet:${o.status}`); },
    fetchGifters: async () => ({ gifters: [{ name: "SELRA", sisa_usd: 10 }] }),
    pokeStockRecompute: async () => { calls.push("poke"); },
  },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const tg = (n) => async () => { calls.push(n); };
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: tg("tgPaid"), notifyFulfilled: tg("tgDone"), notifyFailed: tg("tgFailed"), notifyRefunded: tg("tgRefund"),
    notifyAdmin: tg("tgAdmin"), renderCancelledCard: tg("tgCancel"), renderProcessingCard: tg("tgProc"),
    buildInvoiceWaUrl: () => null, isInternationalPayment: () => false, keepsPaymentMethodOnConfirm: () => true,
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});
const { ORDER_ACTIONS, _drainSideEffects, legacyGuard, runOrderAction } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "test" };

function reset(extra = {}) {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "MN-261213-120000-AAAA", status: "paid", game_slug: "sky-via-gift", order_source: "manual", custom_data: { gifter_code: "SELRA" }, manual_meta: { origin: "panel" }, ...extra });
  calls.length = 0;
}

test("manual: set_processing / DONE / FAILED / ganti gifter → tanpa Telegram, sheet tetap", async () => {
  reset({ game_slug: "manual" });
  assert.equal((await ORDER_ACTIONS.set_processing(ID, "", actor)).ok, true);
  assert.equal((await ORDER_ACTIONS.mark_done(ID, "", actor)).ok, true);
  await _drainSideEffects();
  assert.deepEqual(calls.filter((c) => c.startsWith("tg")), []);
  assert.ok(calls.includes("sheet:done"));
  reset();
  assert.equal((await ORDER_ACTIONS.change_gifter(ID, "SELRA2", actor)).ok, false); // tidak ada di sheet
  db.tables.orders[0].custom_data.gifter_code = "OLD";
  assert.equal((await ORDER_ACTIONS.change_gifter(ID, "SELRA", actor)).ok, true);
  assert.equal((await ORDER_ACTIONS.mark_failed(ID, "", actor)).ok, true);
  await _drainSideEffects();
  assert.deepEqual(calls.filter((c) => c.startsWith("tg")), []);
});

test("order web tetap dapat Telegram seperti biasa", async () => {
  reset({ order_source: "web", game_slug: "capcut", manual_meta: null });
  await ORDER_ACTIONS.mark_done(ID, "", actor);
  await _drainSideEffects();
  assert.ok(calls.includes("tgDone"));
});

test("order lama dari sheet TANPA ID ORDER (LEGACY-…): aksi ditolak", async () => {
  reset({ manual_ref: "LEGACY-20261205-ABC-1", order_code: "MS-LEGACY-20261205-ABC-1", manual_meta: { origin: "sheet" } });
  const r = await legacyGuard("mark_done", ID);
  assert.equal(r.ok, false);
  assert.match(r.message, /hanya tampilan/);
  reset();
  assert.equal(await legacyGuard("mark_done", ID), null);
  assert.equal(await legacyGuard("set_product_hidden", ID), null);
});

test("order lama DENGAN ID ORDER: boleh diproses, ditandai adopted, sheet ditulis", async () => {
  reset({ manual_ref: "OM-1205-0042", order_code: "MS-OM-1205-0042", manual_meta: { origin: "sheet", sheet_row: 57 } });
  assert.equal(await legacyGuard("mark_done", ID), null);
  assert.ok(db.tables.orders[0].manual_meta.adopted_at, "adopted_at terisi");
  assert.equal(db.tables.orders[0].manual_meta.sheet_row, 57, "meta lama dipertahankan");
  assert.equal((await ORDER_ACTIONS.mark_done(ID, "", actor)).ok, true);
  await _drainSideEffects();
  assert.ok(calls.includes("sheet:done"));
  assert.deepEqual(calls.filter((c) => c.startsWith("tg")), []);
});

test("runOrderAction (dipakai cocokkan mutasi): confirm_paid lewat legacyGuard", async () => {
  reset({ status: "expired", manual_ref: "LEGACY-20261205-ABC-1", order_code: "MS-LEGACY-20261205-ABC-1", manual_meta: { origin: "sheet" } });
  const r = await runOrderAction("confirm_paid", ID, "", actor);
  assert.equal(r.ok, false);
  assert.match(r.message, /hanya tampilan/);
  assert.equal(db.tables.orders[0].status, "expired", "order legacy tidak berubah");
  assert.equal((await runOrderAction("nope", ID, "", actor)).status, 400);
});

test("ganti gifter mematikan 'sudah berteman' pembeli; friend_reset mengosongkan Friend Added + jadwal", async () => {
  reset();
  Object.assign(db.tables.orders[0], { custom_data: { gifter_code: "OLD", friend_preselected: true }, friend_added_at: "2026-12-24T03:00:00Z", scheduled_send_at: "2026-12-24T03:00:00Z" });
  assert.equal((await ORDER_ACTIONS.change_gifter(ID, "SELRA", actor)).ok, true);
  let o = db.tables.orders[0];
  assert.equal(o.custom_data.friend_preselected, false);
  assert.equal(o.friend_added_at, null);
  assert.equal(o.scheduled_send_at, null);

  assert.equal((await ORDER_ACTIONS.friend_added(ID, "", actor)).ok, true);
  assert.ok(db.tables.orders[0].friend_added_at);
  const r = await ORDER_ACTIONS.friend_reset(ID, "", actor);
  assert.equal(r.ok, true);
  o = db.tables.orders[0];
  assert.equal(o.friend_added_at, null);
  assert.equal(o.scheduled_send_at, null);
  assert.equal(o.custom_data.friend_preselected, false);
  assert.equal(o.custom_data.gifter_code, "SELRA"); // gifter tidak berubah
  assert.equal((await ORDER_ACTIONS.friend_reset(ID, "", actor)).ok, true); // ulang = aman

  o.status = "done";
  assert.equal((await ORDER_ACTIONS.friend_reset(ID, "", actor)).ok, false);
  await _drainSideEffects();
});
