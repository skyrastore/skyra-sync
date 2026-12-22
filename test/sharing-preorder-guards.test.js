// Sharing (lead/member) + selisih pre-order: aturan murni dan penjaga aksi panel.
// node --test --experimental-test-module-mocks test/sharing-preorder-guards.test.js
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const LEAD = "22222222-2222-4222-8222-222222222201";
const MEMBER = "22222222-2222-4222-8222-222222222202";
const PRE = "22222222-2222-4222-8222-222222222203";
const P_LEAD = "33333333-3333-4333-8333-333333333301";
const P_MEMBER = "33333333-3333-4333-8333-333333333302";
const P_ITEM = "33333333-3333-4333-8333-333333333303";
const START = "2027-01-18T08:00:00.000Z";
const db = makeDb({
  orders: [],
  admin_audit_log: [],
  products: [
    { id: P_LEAD, event_start: START },
    { id: P_MEMBER, event_start: START },
    { id: P_ITEM, event_start: START },
  ],
  preorder_prices: [],
  preorder_adjustments: [],
});
const sent = [];
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", { namedExports: { pushOrderToSheet: async (o) => { sent.push(o); }, fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {} } });
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: async () => {}, notifyFulfilled: async () => {}, notifyFailed: async () => {}, notifyRefunded: async () => {}, notifyAdmin: async () => {},
    renderCancelledCard: async () => {}, renderProcessingCard: async () => {}, buildInvoiceWaUrl: () => "https://wa.me/x",
    isInternationalPayment: () => false, keepsPaymentMethodOnConfirm: () => true, refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const S = await import("../src/sharing.js");
const D = await import("../src/preorder-diff.js");
const G = await import("../src/order-guards.js");
const { ORDER_ACTIONS: ACTIONS } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "admin@test" };
const base = { supplier: "manual", payment_method: "qris_gopay", custom_data: {}, qty: 1, subtotal_idr: 105000, total_idr: 105000, created_at: "2026-12-22T05:00:00.000Z", paid_at: "2026-12-22T06:00:00.000Z" };
const put = (o) => { db.tables.orders = db.tables.orders.filter((x) => x.id !== o.id); db.tables.orders.push({ ...base, ...o }); };
const realNow = Date.now;
const at = (iso) => { Date.now = () => Date.parse(iso); };
test.afterEach(() => { Date.now = realNow; });

test("deteksi produk sharing sama dengan web: nama + game", () => {
  assert.equal(S.isSharingMember({ game_slug: "sky-via-gift", product_name: "Sharing Member Gathering" }), true);
  assert.equal(S.isSharingMember({ game_slug: "sky-via-gift", product_name: " sharing  member  Pearl" }), true);
  assert.equal(S.isSharingMember({ game_slug: "sky-via-id", product_name: "Sharing Member Gathering" }), false);
  assert.equal(S.isSharingMember({ game_slug: "sky-via-gift", product_name: "Sharing Member" }), false);
  assert.equal(S.isSharingLead({ game_slug: "sky-via-id", product_name: "Sharing Lead Gathering" }), true);
  assert.equal(S.isSharingLead({ game_slug: "sky-via-login", product_name: "Sharing Lead" }), false);
  assert.equal(S.isSharingMember({ game_slug: "sky-via-gift", product_name: "Gift Pass Gathering" }), false);
});

test("kunci refund sharing: sejak 72 jam sebelum event_start, hanya order sharing", () => {
  const lead = { game_slug: "sky-via-id", product_name: "Sharing Lead Gathering" };
  const t = Date.parse(START);
  assert.equal(S.sharingRefundLocked(lead, START, t - 72 * 3600e3 - 1), false);
  assert.equal(S.sharingRefundLocked(lead, START, t - 72 * 3600e3), true);
  assert.equal(S.sharingRefundLocked(lead, START, t + 5 * 86400e3), true);
  assert.equal(S.sharingRefundLocked(lead, null, t), false);
  assert.equal(S.sharingRefundLocked({ game_slug: "sky-via-id", product_name: "Triple Pass Gathering" }, START, t), false);
});

test("selisih pre-order: kurang / lebih / pas, add-on tidak dihitung, order setelah rilis bukan pre-order", () => {
  const o = { qty: 2, subtotal_idr: 165000, custom_data: { addon_friendship_price_idr: 5000 }, created_at: "2026-12-22T05:00:00Z" };
  assert.equal(D.preorderDiffIdr(o, 160000), 160000);
  assert.equal(D.preorderDiffIdr(o, 80000), 0);
  assert.equal(D.preorderDiffIdr(o, 70000), -20000);
  assert.equal(D.preorderDiffIdr(o, null), 0);
  assert.equal(D.preorderDueIdr(o, 160000, START, null), 160000);
  assert.equal(D.preorderDueIdr(o, 160000, START, "billed"), 160000);
  assert.equal(D.preorderDueIdr(o, 160000, START, "settled"), 0);
  assert.equal(D.preorderDueIdr(o, 160000, START, "waived"), 0);
  assert.equal(D.preorderDueIdr(o, 70000, START, null), 0);
  assert.equal(D.preorderDueIdr({ ...o, created_at: "2027-01-19T00:00:00Z" }, 160000, START, null), 0);
});

test("mark_done: kursi Sharing Member tidak diminta gifter; Sky Gift biasa tetap diminta", async () => {
  put({ id: MEMBER, order_code: "SKY-M", game_slug: "sky-via-gift", product_name: "Sharing Member Gathering", product_id: P_MEMBER, status: "paid", custom_data: { friend_code: "ABCD-1234-EFGH", buyer_name: "Rina" } });
  const r = await ACTIONS.mark_done(MEMBER, "", actor);
  assert.equal(r.ok, true, r.message);
  put({ id: MEMBER, order_code: "SKY-G", game_slug: "sky-via-gift", product_name: "Season Pass", product_id: null, status: "paid", custom_data: {} });
  const g = await ACTIONS.mark_done(MEMBER, "", actor);
  assert.equal(g.ok, false);
  assert.match(g.message, /Pilih gifter/);
});

test("mark_failed + refund: order sharing ditolak sejak H-3, boleh sebelum itu; order lain tidak terpengaruh", async () => {
  put({ id: LEAD, order_code: "SKY-L", game_slug: "sky-via-id", product_name: "Sharing Lead Gathering", product_id: P_LEAD, status: "paid" });
  at("2027-01-16T08:00:00.000Z"); // 48 jam sebelum mulai
  const locked = await ACTIONS.mark_failed(LEAD, "", actor);
  assert.equal(locked.ok, false);
  assert.match(locked.message, /3 hari sebelum season mulai/);
  assert.equal(db.tables.orders.find((x) => x.id === LEAD).status, "paid");
  assert.equal(await G.sharingRefundBlock({ ...db.tables.orders.find((x) => x.id === LEAD), status: "done" }), S.SHARING_REFUND_LOCK_MSG);
  const refund = await ACTIONS.refund_preview(LEAD, "manual");
  assert.equal(refund.ok, false);

  at("2027-01-10T08:00:00.000Z"); // 8 hari sebelum mulai
  assert.equal(await G.sharingRefundBlock(db.tables.orders.find((x) => x.id === LEAD)), null);
  const okFail = await ACTIONS.mark_failed(LEAD, "", actor);
  assert.equal(okFail.ok, true, okFail.message);

  at("2027-01-17T08:00:00.000Z");
  put({ id: PRE, order_code: "SKY-T", game_slug: "sky-via-id", product_name: "Triple Pass Gathering", product_id: P_ITEM, status: "paid" });
  const other = await ACTIONS.mark_failed(PRE, "", actor);
  assert.equal(other.ok, true, other.message);
  // Belum pernah dibayar → tidak dikunci.
  assert.equal(await G.sharingRefundBlock({ game_slug: "sky-via-id", product_name: "Sharing Lead Gathering", product_id: P_LEAD, paid_at: null }), null);
});

test("mark_done: pre-order yang masih kurang bayar ditolak; lunas / dilewati owner / tanpa harga asli → boleh", async () => {
  const fresh = () => put({ id: PRE, order_code: "SKY-P", game_slug: "sky-via-id", product_name: "Wondrous Snowflake", product_id: P_ITEM, status: "paid", subtotal_idr: 80000, total_idr: 80000 });
  fresh();
  assert.equal((await ACTIONS.mark_done(PRE, "", actor)).ok, true, "tanpa harga asli tidak ada larangan");

  fresh();
  db.tables.preorder_prices.push({ product_id: P_ITEM, final_price_idr: 160000 });
  const blocked = await ACTIONS.mark_done(PRE, "", actor);
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, /kurang bayar Rp80\.000/);
  assert.equal(db.tables.orders.find((x) => x.id === PRE).status, "paid");

  db.tables.preorder_adjustments.push({ order_id: PRE, state: "billed" });
  assert.equal((await ACTIONS.mark_done(PRE, "", actor)).ok, false, "sudah ditagih belum berarti lunas");

  db.tables.preorder_adjustments[0].state = "waived";
  assert.equal((await ACTIONS.mark_done(PRE, "", actor)).ok, true, "owner melewati");

  fresh();
  db.tables.preorder_adjustments[0].state = "settled";
  assert.equal((await ACTIONS.mark_done(PRE, "", actor)).ok, true);

  // Harga asli lebih rendah (lebih bayar) tidak menahan pengiriman.
  fresh();
  db.tables.preorder_adjustments.length = 0;
  db.tables.preorder_prices[0].final_price_idr = 50000;
  assert.equal((await ACTIONS.mark_done(PRE, "", actor)).ok, true);
});
