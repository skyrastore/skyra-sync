// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const ID = "11111111-1111-4111-8111-111111111111";
const db = makeDb({ orders: [], admin_audit_log: [] });
const slow = { sheetStarted: 0, sheetDone: 0, order: [] };
let releaseSheet;

mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: {
    pushOrderToSheet: async (o) => {
      slow.sheetStarted++;
      slow.order.push(`sheet:${o.status}`);
      await new Promise((r) => (releaseSheet = r)); // never resolves until test says so
      slow.sheetDone++;
    },
    fetchGifters: async () => ({ gifters: [] }),
    pokeStockRecompute: async () => {},
  },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const note = (n) => async (o) => { slow.order.push(`${n}:${o.status}`); };
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: note("tgPaid"),
    notifyFulfilled: note("tgDone"),
    notifyFailed: note("tgFailed"),
    notifyRefunded: note("tgRefund"),
    notifyAdmin: async () => {},
    renderCancelledCard: note("tgCancel"),
    renderProcessingCard: note("tgProc"),
    buildInvoiceWaUrl: () => "https://wa.me/x",
    isInternationalPayment: () => false,
    keepsPaymentMethodOnConfirm: () => true,
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const { ORDER_ACTIONS, _drainSideEffects, retryNeedsCheck } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "test" };

function reset(status) {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "SKY-T-ABC123", status, game_slug: "capcut", custom_data: {}, payment_method: "qris_gopay" });
  slow.order.length = 0;
}

test("confirm_paid replies before the slow sheet push finishes", async () => {
  reset("pending_payment");
  const t0 = Date.now();
  const r = await ORDER_ACTIONS.confirm_paid(ID, "", actor);
  assert.equal(r.ok, true);
  assert.equal(r.order.status, "paid");
  assert.ok(Date.now() - t0 < 1000, "must not wait for side effects");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(slow.sheetStarted, 1);
  assert.equal(slow.sheetDone, 0, "sheet push still running in background");
  releaseSheet();
  await _drainSideEffects();
  assert.equal(slow.sheetDone, 1);
});

test("second confirm_paid click is ok (idempotent), not a failure", async () => {
  reset("paid");
  const r = await ORDER_ACTIONS.confirm_paid(ID, "", actor);
  assert.equal(r.ok, true);
  assert.match(r.message, /Sudah dibayar/);
});

test("mark_done twice → second is ok 'Sudah DONE'; effects run in order per order", async () => {
  reset("paid");
  const a = await ORDER_ACTIONS.mark_done(ID, "", actor);
  assert.equal(a.ok, true);
  const b = await ORDER_ACTIONS.mark_done(ID, "", actor);
  assert.equal(b.ok, true);
  assert.match(b.message, /Sudah DONE/);
  await new Promise((r) => setTimeout(r, 10));
  releaseSheet();
  await _drainSideEffects();
  assert.deepEqual(slow.order.slice(0, 2), ["tgDone:done", "sheet:done"]);
});

test("mark_failed / cancel / friend_added retries are ok", async () => {
  reset("failed");
  assert.equal((await ORDER_ACTIONS.mark_failed(ID, "", actor)).ok, true);
  reset("cancelled");
  assert.equal((await ORDER_ACTIONS.cancel_pending(ID, "", actor)).ok, true);
  reset("paid");
  db.tables.orders[0].game_slug = "sky-via-gift";
  db.tables.orders[0].friend_added_at = "2026-12-12T00:00:00Z";
  assert.equal((await ORDER_ACTIONS.friend_added(ID, "", actor)).ok, true);
});

test("real guard refusals still refuse", async () => {
  reset("pending_payment");
  const r = await ORDER_ACTIONS.mark_done(ID, "", actor);
  assert.equal(r.ok, false);
  assert.match(r.message, /Tidak bisa DONE/);
});

test("audit row written for a real change", async () => {
  reset("paid");
  const before = db.tables.admin_audit_log.length;
  await ORDER_ACTIONS.set_processing(ID, "", actor);
  assert.equal(db.tables.admin_audit_log.length, before + 1);
  await new Promise((r) => setTimeout(r, 10));
  releaseSheet?.();
  await _drainSideEffects();
});

test("set_product_hidden menolak produk Heart (diatur dari menu Heart)", async () => {
  const PID = "33333333-3333-4333-8333-333333333333";
  (db.tables.products ||= []).push({ id: PID, name: "Instant 100 Heart", supplier: "heart", is_available: false, admin_hidden: false });
  const r = await ORDER_ACTIONS.set_product_hidden(PID, "on", actor);
  assert.equal(r.ok, false);
  assert.match(r.message, /menu Heart/);
  assert.equal(db.tables.products.find((p) => p.id === PID).admin_hidden, false);
});

test("confirm_paid Sky Gift 'sudah berteman' → jadwal kirim diisi (pre-order ditahan trigger DB), bukan Butuh proses", async () => {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "SKY-T-GIFT01", status: "pending_payment", game_slug: "sky-via-gift", custom_data: { friend_preselected: true }, payment_method: "qris_gopay", scheduled_send_at: null, friend_added_at: null });
  const r = await ORDER_ACTIONS.confirm_paid(ID, "", actor);
  assert.equal(r.ok, true);
  const o = db.tables.orders[0];
  assert.ok(o.scheduled_send_at, "scheduled_send_at harus terisi");
  assert.ok(o.friend_added_at, "friend_added_at harus terisi");
  await new Promise((r) => setTimeout(r, 10));
  if (releaseSheet) releaseSheet();
  await _drainSideEffects();
});

test("confirm_paid Sky Gift tanpa preselect → jadwal tetap kosong (tunggu Friend Added)", async () => {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "SKY-T-GIFT02", status: "pending_payment", game_slug: "sky-via-gift", custom_data: {}, payment_method: "qris_gopay", scheduled_send_at: null, friend_added_at: null });
  await ORDER_ACTIONS.confirm_paid(ID, "", actor);
  assert.equal(db.tables.orders[0].scheduled_send_at, null);
  await new Promise((r) => setTimeout(r, 10));
  if (releaseSheet) releaseSheet();
  await _drainSideEffects();
});

test("retry UniPlay: wajib 'sudah dicek' bila pernah inquiry / confirm gagal", () => {
  assert.equal(retryNeedsCheck({ supplier: "uniplay", uniplay_inquiry_id: "INQ1" }), true);
  assert.equal(retryNeedsCheck({ supplier: "uniplay", fulfill_log: [{ action: "confirm_failed" }] }), true);
  assert.equal(retryNeedsCheck({ supplier: "uniplay", fulfill_log: [{ action: "inquiry_failed" }] }), false);
  assert.equal(retryNeedsCheck({ supplier: "manual", uniplay_inquiry_id: "x" }), false);
});
