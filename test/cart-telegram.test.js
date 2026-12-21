// Keranjang (cart) — kartu Telegram: satu kartu keranjang dengan nominal ASLI yang dicek
// (total keranjang, kode unik keranjang, USD keranjang), tidak pernah bagian baris.
// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const db = makeDb({ orders: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const TG = await import("../src/telegram.js");

const rows = (over = {}) =>
  [3, 1, 2].map((i) => ({
    id: `c${i}`, order_code: `SKY-20261219-CART0${i}`, status: "pending_payment", game_name: "Sky: Children of the Light", game_slug: "sky-via-id",
    product_name: `Item <${i}>`, qty: i, total_idr: 50041, subtotal_idr: 50000, supplier: "manual", phone: "081234567890", email: "buyer@example.com",
    custom_data: { buyer_name: "Rani", gifter_rate_idr_at_pick: 15999 }, voucher_code: null, voucher_discount_idr: 0,
    cart_id: "c1", cart_index: i, cart_size: 3, cart_code: "SKY-20261219-CART01", cart_total_idr: 150123, payment_method: "qris_gopay",
    payment_meta: { method: "qris_gopay", base_total_idr: 50000, unique_code_idr: 41, cart: { total_idr: 150123, base_total_idr: 150000, unique_code_idr: 123, voucher_discount_idr: 0 } },
    ...over,
  }));

test("kartu keranjang QRIS: kode keranjang, 3 item urut, total keranjang + kode unik KERANJANG", () => {
  const card = TG.fmtCart(rows());
  assert.match(card, /KERANJANG PENDING_PAYMENT<\/b> · <code>SKY-20261219-CART01<\/code> · 3 item/);
  const i1 = card.indexOf("1. <b>Item &lt;1&gt;</b>");
  const i2 = card.indexOf("2. <b>Item &lt;2&gt;</b> ×2");
  const i3 = card.indexOf("3. <b>Item &lt;3&gt;</b> ×3");
  assert.ok(i1 > 0 && i2 > i1 && i3 > i2);
  assert.match(card, /BAYAR \(satu pembayaran\)<\/b>\n<b>Rp ?150\.123<\/b> · QRIS GoPay \(manual\) · kode unik \+Rp ?123/);
  assert.doesNotMatch(card, /kode unik \+Rp ?41\b/); // bukan kode unik bagian baris
  assert.match(card, /yang dicek di mutasi adalah total keranjang/);
  assert.match(card, /Rani/);
  // tanpa modal / rate gifter / nama supplier
  assert.doesNotMatch(card, /15999|15\.999|supplier|modal|cost/i);
});

test("kartu keranjang PayPal: USD KERANJANG; voucher keranjang", () => {
  const card = TG.fmtCart(rows({ payment_method: "paypal", voucher_code: "SKYRA5", voucher_discount_idr: 1667, payment_meta: { usd_total: 3.52, usd_base: 3.22, cart: { usd_total: 10.56, usd_base: 9.68, voucher_discount_idr: 5000, base_total_idr: 150123 } } }));
  assert.match(card, /<b>Rp ?150\.123<\/b> · PayPal \$10\.56/);
  assert.doesNotMatch(card, /\$3\.52/);
  assert.match(card, /voucher SKYRA5 −Rp ?5\.000/);
});

test("refund preview baris keranjang QRIS memakai tier total keranjang", () => {
  const line = rows()[0];
  assert.deepEqual(TG.refundBreakdown(line), { fee: Math.ceil(50041 * 0.007), net: 50041 - Math.ceil(50041 * 0.007) });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "qris_gopay", total_idr: 50041 }), { fee: 0, net: 50041 });
});

test("keranjang campur game: nama game per item, item supplier otomatis ditandai, tanpa nama supplier", () => {
  const list = rows();
  list[0].game_name = "Mobile Legends"; list[0].game_slug = "mobile-mobile-legends-bang-bang-id"; list[0].supplier = "uniplay"; // baris 3
  const card = TG.fmtCart(list);
  assert.match(card, /🎮 ITEM<\/b> — 2 game/);
  assert.match(card, /1\. <i>Sky: Children of the Light<\/i> · <b>Item &lt;1&gt;<\/b>/);
  assert.match(card, /3\. <i>Mobile Legends<\/i> · <b>Item &lt;3&gt;<\/b> ×3 — Rp ?50\.041 · <i>otomatis<\/i>/);
  assert.doesNotMatch(card, /uniplay/i);
  // satu game → tampilan lama (nama game sekali di judul, tanpa label per item)
  const one = TG.fmtCart(rows());
  assert.match(one, /🎮 ITEM<\/b> — Sky: Children of the Light/);
  assert.doesNotMatch(one, /<i>Sky: Children of the Light<\/i> · /);
});
