// Guard Tahap A (QC): order Heart tidak ke ORDER WEB, refund parsial ≤ dibayar.
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
process.env.APPS_SCRIPT_URL ||= "http://localhost:1/never";
process.env.APPS_SCRIPT_SECRET ||= "test";

const L = await import("../src/heart/logic.js");
const { isHeartOrder } = await import("../src/heart/hooks.js");
const { pushOrderToSheet, shouldPushOrderToSheet } = await import("../src/sheet-sync.js");

test("order Heart tidak ditulis ke ORDER WEB", async () => {
  const heartBySupplier = { order_code: "SKY-X", supplier: "heart", game_slug: "heart-sky-service", total_idr: 50000 };
  const heartBySlug = { order_code: "SKY-Y", game_slug: "heart-sky-service" };
  assert.equal(isHeartOrder(heartBySupplier), true);
  assert.equal(isHeartOrder(heartBySlug), true);
  assert.equal(isHeartOrder({ supplier: "manual", game_slug: "sky-via-gift" }), false);
  assert.equal(shouldPushOrderToSheet(heartBySupplier), false);
  assert.equal(shouldPushOrderToSheet({ supplier: "uniplay", game_slug: "roblox-username" }), true);
  // Tanpa id/order_code fetch: objek Heart langsung dilewati sebelum jaringan.
  const r = await pushOrderToSheet(heartBySupplier);
  assert.deepEqual(r, { success: true, skipped: "heart" });
});

test("paidBaseIdr: total setelah voucher/diskon, tanpa kode unik & fee", () => {
  assert.equal(L.paidBaseIdr({ subtotal_idr: 100000, total_idr: 90837, payment_meta: { unique_code_idr: 837 } }), 90000);
  assert.equal(L.paidBaseIdr({ subtotal_idr: 20000, total_idr: 19800, admin_fee_idr: 0 }), 19800);
  assert.equal(L.paidBaseIdr({ subtotal_idr: 20000, total_idr: 20500, admin_fee_idr: 500 }), 20000);
  assert.equal(L.paidBaseIdr({ subtotal_idr: 45000, total_idr: 0 }), 45000);
});

test("refund parsial tidak pernah melebihi nominal dibayar", () => {
  // Order 500 heart Rp120.000 tapi dibayar Rp90.000 (voucher).
  const paid = L.paidBaseIdr({ subtotal_idr: 120000, total_idr: 90412, payment_meta: { unique_code_idr: 412 } });
  let r = L.partialRefund({ qty: 500, sent: 0, priceIdr: paid, heart: 250 });
  assert.equal(r.ok, true);
  assert.equal(r.idr, 45000);
  r = L.partialRefund({ qty: 250, sent: 0, priceIdr: paid, heart: 250, refundedHeart: 250, refundedIdr: 45000 });
  assert.equal(r.idr, 45000);
  assert.ok(r.refundIdr <= paid);
  // Pembulatan tidak bisa melewati sisa yang dibayar.
  r = L.partialRefund({ qty: 3, sent: 0, priceIdr: 100, heart: 3, refundedHeart: 0, refundedIdr: 99 });
  assert.equal(r.idr, 1);
});

import { normFriendCode as nfc, checkFriendCodes as cfc, ALREADY_FRIENDS as AF } from "../src/heart/logic.js";
test("friend code: normalisasi strip/spasi/huruf kecil", () => {
  assert.equal(nfc("abcd1234efgh"), "ABCD-1234-EFGH");
  assert.equal(nfc(" abcd 1234-efgh "), "ABCD-1234-EFGH");
  assert.equal(nfc("Already Friends"), AF);
  assert.equal(nfc("-"), "");
  assert.equal(nfc("abc"), null);
});
test("friend code: special minimal 1 kode, non-special boleh already friends", () => {
  assert.deepEqual(cfc(["abcd1234efgh", "-", ""], true), { ok: true, codes: ["ABCD-1234-EFGH"] });
  assert.equal(cfc(["-", "", ""], true).ok, false);
  assert.equal(cfc(["ABCD-1234-EFGH", "abcd1234efgh"], true).ok, false);
  assert.deepEqual(cfc(["sudah berteman"], false), { ok: true, codes: [AF] });
  assert.equal(cfc([""], false).ok, false);
});
