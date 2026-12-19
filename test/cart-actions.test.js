// Keranjang (cart) — aksi panel: confirm_paid / cancel_pending satu baris = seluruh keranjang,
// efek samping sekali per keranjang (voucher) dan per baris (audit, Telegram, Sheet).
// DB tiruan + tiruan trigger orders_cart_cascade (trigger aslinya diuji di test/cart.test.js, PGlite).
// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [], admin_audit_log: [], vouchers_claimed: [] });
// Tiruan trigger: perubahan status pembayaran satu baris keranjang berlaku ke baris lain.
const FROM = { paid: ["pending_payment", "expired"], expired: ["pending_payment"], cancelled: ["pending_payment"] };
const realFrom = db.from;
db.from = (name) => {
  const q = realFrom(name);
  if (name !== "orders") return q;
  let patch = null;
  const update = q.update;
  q.update = (p) => { patch = p; return update(p); };
  const run = q.run;
  q.run = () => {
    const r = run();
    if (patch?.status && FROM[patch.status]) {
      for (const hit of r.data || []) {
        if (!hit.cart_id) continue;
        for (const row of db.tables.orders) {
          if (row.cart_id !== hit.cart_id || row.id === hit.id || !FROM[patch.status].includes(row.status)) continue;
          row.status = patch.status;
          if (patch.status === "paid") { row.paid_at = patch.paid_at; row.payment_method = patch.payment_method; }
        }
      }
    }
    return r;
  };
  return q;
};
const rpcCalls = [];
db.rpc = async (fn, args) => { rpcCalls.push([fn, args]); return { data: 1, error: null }; };

const fx = [];
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: { pushOrderToSheet: async (o) => { fx.push(`sheet:${o.order_code}:${o.status}`); }, fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {} },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const note = (n) => async (o) => { fx.push(`${n}:${o.order_code}:${o.status}`); };
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: note("tgPaid"), notifyFulfilled: note("tgDone"), notifyFailed: note("tgFailed"), notifyRefunded: note("tgRefund"), notifyAdmin: async () => {},
    renderCancelledCard: note("tgCancel"), renderProcessingCard: note("tgProc"), buildInvoiceWaUrl: () => "https://wa.me/x",
    keepsPaymentMethodOnConfirm: (o) => ["paypal", "wise", "qris_gopay"].includes(String(o?.payment_method || "").toLowerCase()),
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});
const alerts = [];
mock.module("../src/admin-alerts.js", { namedExports: { recordAlert: async (m) => { alerts.push(m); } } });

const { ORDER_ACTIONS, _drainSideEffects } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "test" };
const A = "a0000000-0000-4000-8000-000000000001";
const B = "a0000000-0000-4000-8000-000000000002";
const D = "a0000000-0000-4000-8000-000000000003";
const USER = "u0000000-0000-4000-8000-000000000001";

function seed(over = {}, n = 3) {
  db.tables.orders.length = 0;
  db.tables.admin_audit_log.length = 0;
  db.tables.vouchers_claimed.length = 0;
  rpcCalls.length = 0; fx.length = 0; alerts.length = 0;
  [A, B, D].slice(0, n).forEach((id, i) => {
    db.tables.orders.push({
      id, order_code: `SKY-C-${i + 1}`, status: "pending_payment", game_slug: "sky-via-id", custom_data: {}, payment_method: "qris_gopay", user_id: USER,
      total_idr: 50041, voucher_code: null, voucher_discount_idr: 0, paid_at: null,
      cart_id: A, cart_index: i + 1, cart_size: n, cart_code: "SKY-C-1", cart_total_idr: 150123, ...over,
    });
  });
}
const st = () => db.tables.orders.map((o) => o.status);

test("confirm_paid satu baris (bukan baris pertama) → SELURUH keranjang paid; audit/Telegram/Sheet per baris", async () => {
  seed();
  const r = await ORDER_ACTIONS.confirm_paid(B, "", actor);
  await _drainSideEffects();
  assert.equal(r.ok, true);
  assert.match(r.message, /keranjang SKY-C-1, 3 item/);
  assert.equal(r.order.id, B);
  assert.deepEqual(st(), ["paid", "paid", "paid"]);
  assert.equal(new Set(db.tables.orders.map((o) => o.paid_at)).size, 1);
  assert.deepEqual(db.tables.orders.map((o) => o.payment_method), ["qris_gopay", "qris_gopay", "qris_gopay"]);
  assert.deepEqual(db.tables.admin_audit_log.map((a) => [a.action, a.order_id, a.before.status, a.after.status]).sort(), [A, B, D].map((id) => ["confirm_paid", id, "pending_payment", "paid"]).sort());
  for (const c of ["SKY-C-1", "SKY-C-2", "SKY-C-3"]) {
    assert.equal(fx.filter((x) => x === `tgPaid:${c}:paid`).length, 1, c);
    assert.equal(fx.filter((x) => x === `sheet:${c}:paid`).length, 1, c);
  }
  assert.deepEqual(rpcCalls, []); // tanpa voucher → tidak ada increment
});

test("confirm_paid idempoten: klik ulang di baris mana pun tidak mengulang efek samping", async () => {
  seed({ voucher_code: "SKYRA5", voucher_discount_idr: 1000 });
  await ORDER_ACTIONS.confirm_paid(A, "", actor);
  await _drainSideEffects();
  const n = { audit: db.tables.admin_audit_log.length, fx: fx.length, rpc: rpcCalls.length };
  for (const id of [A, B, D]) {
    const r = await ORDER_ACTIONS.confirm_paid(id, "", actor);
    assert.equal(r.ok, true);
    assert.match(r.message, /Sudah dibayar/);
  }
  await _drainSideEffects();
  assert.deepEqual({ audit: db.tables.admin_audit_log.length, fx: fx.length, rpc: rpcCalls.length }, n);
});

test("invarian (c): pemakaian voucher dihitung SEKALI per keranjang, walau bagian diskon baris pertama 0", async () => {
  seed({ voucher_code: "SKYRA5", voucher_discount_idr: 0 });
  db.tables.orders[2].voucher_discount_idr = 5000;
  await ORDER_ACTIONS.confirm_paid(D, "", actor);
  await _drainSideEffects();
  assert.deepEqual(rpcCalls, [["increment_voucher_usage", { p_code: "SKYRA5" }]]);
});

test("keranjang kedaluwarsa dibayar telat: semua baris paid, reservasi voucher dipasang lagi dengan kunci cart_id", async () => {
  seed({ status: "expired", voucher_code: "SKYRA5", voucher_discount_idr: 1000 });
  db.tables.vouchers_claimed.push({ user_id: USER, voucher_code: "SKYRA5", used_at: null, used_order_id: null }); // sudah dilepas expirer
  const r = await ORDER_ACTIONS.confirm_paid(D, "", actor);
  await _drainSideEffects();
  assert.equal(r.ok, true);
  assert.deepEqual(st(), ["paid", "paid", "paid"]);
  assert.equal(db.tables.vouchers_claimed[0].used_order_id, A);
  assert.ok(db.tables.vouchers_claimed[0].used_at);
  assert.equal(rpcCalls.length, 1);
});

test("keranjang yang dibatalkan admin tidak bisa ditandai bayar; tidak ada yang berubah", async () => {
  seed({ status: "cancelled" });
  const r = await ORDER_ACTIONS.confirm_paid(B, "", actor);
  await _drainSideEffects();
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.deepEqual(st(), ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual([db.tables.admin_audit_log.length, fx.length, rpcCalls.length], [0, 0, 0]);
});

test("data keranjang tidak lengkap (baris hilang) → ditolak, tidak ada yang diubah", async () => {
  seed({ cart_size: 3 }, 2);
  const r = await ORDER_ACTIONS.confirm_paid(B, "", actor);
  assert.equal(r.ok, false);
  assert.deepEqual(st(), ["pending_payment", "pending_payment"]);
});

test("cancel_pending satu baris → seluruh keranjang batal, voucher dilepas sekali, Sheet per baris", async () => {
  seed({ voucher_code: "SKYRA5", voucher_discount_idr: 1000 });
  db.tables.vouchers_claimed.push({ user_id: USER, voucher_code: "SKYRA5", used_at: "2026-12-19T00:00:00Z", used_order_id: A });
  const r = await ORDER_ACTIONS.cancel_pending(B, "", actor);
  await _drainSideEffects();
  assert.equal(r.ok, true);
  assert.match(r.message, /Keranjang dibatalkan \(3 item\)/);
  assert.deepEqual(st(), ["cancelled", "cancelled", "cancelled"]);
  assert.deepEqual([db.tables.vouchers_claimed[0].used_at, db.tables.vouchers_claimed[0].used_order_id], [null, null]);
  // batal dari baris BUKAN pertama: tepat satu baris audit per item (tidak dobel, tidak ada yang terlewat)
  assert.deepEqual(db.tables.admin_audit_log.filter((a) => a.action === "cancel_pending").map((a) => a.order_id).sort(), [A, B, D].sort());
  for (const c of ["SKY-C-1", "SKY-C-2", "SKY-C-3"]) assert.equal(fx.filter((x) => x === `sheet:${c}:cancelled`).length, 1, c);
});

test("order tunggal tidak berubah: confirm_paid hanya menyentuh order itu", async () => {
  seed();
  db.tables.orders.push({ id: "s1", order_code: "SKY-S-1", status: "pending_payment", game_slug: "capcut", custom_data: {}, payment_method: "qris_gopay", total_idr: 150123 });
  const r = await ORDER_ACTIONS.confirm_paid("s1", "", actor);
  await _drainSideEffects();
  assert.equal(r.message, "Ditandai sudah bayar");
  assert.deepEqual(st(), ["pending_payment", "pending_payment", "pending_payment", "paid"]);
});

// ── Expirer ──
test("expirer: keranjang QRIS lewat 60 menit → semua baris expired, voucher dilepas sekali (kunci cart_id), Sheet per baris", async () => {
  const { expireStaleOrders } = await import("../src/expirer.js");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  seed({ created_at: old, voucher_code: "SKYRA5", voucher_discount_idr: 0 });
  db.tables.orders[1].voucher_discount_idr = 5000;
  db.tables.vouchers_claimed.push({ user_id: USER, voucher_code: "SKYRA5", used_at: old, used_order_id: A });
  // order tunggal baru & keranjang yang sudah dibayar tidak tersentuh
  db.tables.orders.push({ id: "s1", order_code: "SKY-S-1", status: "pending_payment", payment_method: "qris_gopay", created_at: new Date().toISOString(), total_idr: 1000 });
  db.tables.orders.push({ id: "p1", order_code: "SKY-P-1", status: "paid", payment_method: "qris_gopay", created_at: old, total_idr: 1000, cart_id: "p1", cart_index: 1, cart_size: 1 });
  const r = await expireStaleOrders();
  assert.equal(r.flipped, 3);
  assert.deepEqual(st(), ["expired", "expired", "expired", "pending_payment", "paid"]);
  assert.deepEqual([db.tables.vouchers_claimed[0].used_at, db.tables.vouchers_claimed[0].used_order_id], [null, null]);
  for (const c of ["SKY-C-1", "SKY-C-2", "SKY-C-3"]) assert.equal(fx.filter((x) => x === `sheet:${c}:expired`).length, 1, c);
  // putaran berikutnya: tidak ada yang diproses lagi
  assert.deepEqual(await expireStaleOrders(), { flipped: 0 });
});
