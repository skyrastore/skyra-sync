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
  sharing_teams: [],
  sharing_team_members: [],
  sharing_refund_unlocks: [],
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

test("kunci refund sharing (murni): jendela H-3 + harus sudah satu tim dengan orang lain", () => {
  const t = Date.parse(START);
  assert.equal(S.sharingRefundWindowClosed(START, t - 72 * 3600e3 - 1), false);
  assert.equal(S.sharingRefundWindowClosed(START, t - 72 * 3600e3), true);
  assert.equal(S.sharingRefundWindowClosed(null, t), false);
  const inWindow = { eventStart: START, nowMs: t - 3600e3 };
  assert.equal(S.sharingRefundLocked({ role: "member", inTeam: true, hasLead: true, members: 1, ...inWindow }), true);
  assert.equal(S.sharingRefundLocked({ role: "member", inTeam: false, hasLead: false, members: 0, ...inWindow }), false, "member tanpa tim");
  assert.equal(S.sharingRefundLocked({ role: "member", inTeam: true, hasLead: false, members: 2, ...inWindow }), false, "tim tanpa lead");
  assert.equal(S.sharingRefundLocked({ role: "lead", inTeam: true, hasLead: true, members: 1, ...inWindow }), true);
  assert.equal(S.sharingRefundLocked({ role: "lead", inTeam: true, hasLead: true, members: 0, ...inWindow }), false, "lead belum punya member");
  assert.equal(S.sharingRefundLocked({ role: "lead", inTeam: true, hasLead: true, members: 2, eventStart: START, nowMs: t - 10 * 86400e3 }), false, "sebelum H-3");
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
  // Harga VIP: per item di bawah harga daftar saat order → dibandingkan dengan harga asli VIP kalau diisi.
  const vip = { qty: 1, subtotal_idr: 75000, product_price_idr: 80000, custom_data: {} };
  assert.equal(D.preorderPaidVip(vip), true);
  assert.equal(D.preorderPaidVip({ ...vip, subtotal_idr: 80000 }), false);
  assert.equal(D.preorderFinalFor(vip, { final_price_idr: 160000, final_price_vip_idr: 150000 }), 150000);
  assert.equal(D.preorderFinalFor(vip, { final_price_idr: 160000, final_price_vip_idr: null }), 160000);
  assert.equal(D.preorderFinalFor({ ...vip, subtotal_idr: 80000 }, { final_price_idr: 160000, final_price_vip_idr: 150000 }), 160000);
});

test("mark_done: kursi Sharing Member tidak diminta gifter; Sky Gift biasa tetap diminta", async () => {
  put({ id: MEMBER, order_code: "SKY-M0", game_slug: "sky-via-gift", product_name: "Sharing Member Gathering", product_id: P_MEMBER, status: "paid", custom_data: { friend_code: "ABCD-1234-EFGH", buyer_name: "Rina" } });
  const r = await ACTIONS.mark_done(MEMBER, "", actor);
  assert.equal(r.ok, true, r.message);
  put({ id: MEMBER, order_code: "SKY-G", game_slug: "sky-via-gift", product_name: "Season Pass", product_id: null, status: "paid", custom_data: {} });
  const g = await ACTIONS.mark_done(MEMBER, "", actor);
  assert.equal(g.ok, false);
  assert.match(g.message, /Pilih gifter/);
});

const TEAM = "44444444-4444-4444-8444-444444444401";
const seat = (members = [MEMBER], lead = LEAD) => {
  db.tables.sharing_teams = [{ id: TEAM, team_key: "gathering", lead_order_id: lead }];
  db.tables.sharing_team_members = members.map((order_id, i) => ({ team_id: TEAM, order_id, slot: i + 1 }));
  db.tables.sharing_refund_unlocks = [];
};
const putLead = (o = {}) => put({ id: LEAD, order_code: "SKY-L", game_slug: "sky-via-id", product_name: "Sharing Lead Gathering", product_id: P_LEAD, status: "paid", ...o });
const putMember = (o = {}) => put({ id: MEMBER, order_code: "SKY-M", game_slug: "sky-via-gift", product_name: "Sharing Member Gathering", product_id: P_MEMBER, status: "paid", custom_data: { friend_code: "ABCD-1234-EFGH" }, ...o });
const row = (id) => db.tables.orders.find((x) => x.id === id);

test("H-3: lead dan member yang sudah setim ditolak (gagal + refund); pesan menyebut jalan keluarnya", async () => {
  putLead(); putMember(); seat();
  at("2027-01-16T08:00:00.000Z"); // 48 jam sebelum mulai
  for (const id of [LEAD, MEMBER]) {
    const r = await ACTIONS.mark_failed(id, "", actor);
    assert.equal(r.ok, false);
    assert.equal(r.message, S.SHARING_REFUND_LOCK_MSG);
    assert.match(r.message, /Owner bisa membuka kuncinya/);
    assert.equal(row(id).status, "paid");
  }
  // Order DONE yang masih setim juga tidak bisa di-refund.
  putLead({ status: "done" });
  const prev = await ACTIONS.refund_preview(LEAD, "manual");
  assert.equal(prev.ok, false);
  assert.equal(prev.message, S.SHARING_REFUND_LOCK_MSG);
  const doit = await ACTIONS.refund_do(LEAD, "manual", actor);
  assert.equal(doit.ok, false);
  assert.equal(doit.message, S.SHARING_REFUND_LOCK_MSG);
});

test("H-3: tetap bisa kalau tidak merugikan siapa pun (tanpa tim, tim tanpa lead, lead tanpa member, belum dibayar, sebelum H-3)", async () => {
  at("2027-01-16T08:00:00.000Z");
  putLead(); putMember();
  seat([]); // lead sendirian
  assert.equal(await G.sharingRefundBlock(row(LEAD)), null, "lead belum punya member");
  db.tables.sharing_teams = []; db.tables.sharing_team_members = [];
  assert.equal(await G.sharingRefundBlock(row(MEMBER)), null, "member tanpa tim");
  seat([MEMBER], null);
  assert.equal(await G.sharingRefundBlock(row(MEMBER)), null, "tim tanpa lead");
  seat(); putLead({ status: "cancelled" });
  assert.equal(await G.sharingRefundBlock(row(MEMBER)), null, "lead-nya sudah tidak aktif");
  putLead(); seat();
  assert.equal(await G.sharingRefundBlock({ ...row(LEAD), paid_at: null }), null, "belum pernah dibayar");
  at("2027-01-10T08:00:00.000Z");
  assert.equal(await G.sharingRefundBlock(row(LEAD)), null, "sebelum H-3");
  const okFail = await ACTIONS.mark_failed(MEMBER, "", actor);
  assert.equal(okFail.ok, true, okFail.message);
  // Order lain (bukan sharing) tidak pernah terkena.
  at("2027-01-17T08:00:00.000Z");
  put({ id: PRE, order_code: "SKY-T", game_slug: "sky-via-id", product_name: "Triple Pass Gathering", product_id: P_ITEM, status: "paid" });
  assert.equal((await ACTIONS.mark_failed(PRE, "", actor)).ok, true);
});

test("H-3: order yang sudah GAGAL sebelum kunci tetap bisa di-refund", async () => {
  at("2027-01-16T08:00:00.000Z");
  putLead({ status: "failed" }); putMember(); seat(); // (trigger DB sudah melepasnya; di sini sengaja masih tercatat setim)
  assert.equal(await G.sharingRefundBlock(row(LEAD)), null);
  const prev = await ACTIONS.refund_preview(LEAD, "manual");
  assert.notEqual(prev.message, S.SHARING_REFUND_LOCK_MSG);
});

test("H-3: owner membuka kunci → jalur panel boleh, jalur Telegram tetap menolak", async () => {
  at("2027-01-16T08:00:00.000Z");
  putLead(); putMember(); seat();
  assert.equal(await G.sharingRefundBlock(row(LEAD)), S.SHARING_REFUND_LOCK_MSG);
  assert.equal(await G.sharingRefundBlock(row(LEAD), { telegram: true }), S.SHARING_REFUND_LOCK_TG_MSG);
  db.tables.sharing_refund_unlocks.push({ order_id: LEAD, reason: "lead sakit, tim setuju", unlocked_by: "owner" });
  assert.equal(await G.sharingRefundBlock(row(LEAD)), null);
  assert.equal(await G.sharingRefundBlock(row(LEAD), { telegram: true }), S.SHARING_REFUND_LOCK_TG_MSG, "Telegram: minta owner lewat panel");
  assert.match(S.SHARING_REFUND_LOCK_TG_MSG, /Minta owner lewat panel/);
  assert.equal(await G.sharingRefundBlock(row(MEMBER)), S.SHARING_REFUND_LOCK_MSG, "kunci dibuka per order");
  const r = await ACTIONS.mark_failed(LEAD, "", actor);
  assert.equal(r.ok, true, r.message);
  assert.equal(row(LEAD).status, "failed");
});

test("Telegram: mulai, pilih, dan konfirmasi refund semuanya mengecek ulang kunci", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/telegram.js", import.meta.url), "utf8");
  assert.equal((src.match(/sharingRefundBlock\((?:lockOrder|order|doOrder), \{ telegram: true \}\)/g) || []).length, 4, "mark_failed, refund_start, refund_confirm, refund_do");
  assert.ok(!/sharingRefundBlock\((?:lockOrder|order|doOrder)\)/.test(src), "tidak ada jalur Telegram yang menghormati kunci owner");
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
