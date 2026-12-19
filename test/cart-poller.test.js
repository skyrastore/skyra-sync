// Keranjang (cart) — poller kartu "order baru": satu kartu per keranjang lewat baris pertama,
// dan penanda created_at tidak boleh menjatuhkan baris ber-timestamp sama.
// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [] });
const cards = [];
let failFor = null;
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/fulfill.js", { namedExports: { fulfillOrder: async () => ({ success: true }), recheckUniPlayOrder: async () => ({ success: true }) } });
mock.module("../src/sheet-sync.js", { namedExports: { pushOrderToSheet: async () => {}, pokeStockRecompute: async () => {} } });
mock.module("../src/heart/hooks.js", { namedExports: { kickHeartRouter: async () => {} } });
mock.module("../src/joki/hooks.js", { namedExports: { kickJokiRouter: async () => {} } });
mock.module("../src/telegram.js", {
  namedExports: {
    // Tiruan notifyNewOrder asli: stempel baris itu; keranjang → stempel semua barisnya.
    notifyNewOrder: async (o) => {
      if (failFor === o.id) throw new Error("telegram timeout");
      cards.push(o.order_code);
      for (const r of db.tables.orders) if (r.id === o.id || (o.cart_id && r.cart_id === o.cart_id)) r.tg_pending_notified_at = "x";
    },
    notifyPaid: async () => {}, notifyFulfilled: async () => {}, notifyFailed: async () => {}, notifyAdmin: async () => {},
  },
});
const { _pollNewPendingOrders, _setLastSeenForTest } = await import("../src/poller.js");

const T = "2026-12-19T10:00:00.000Z";
const row = (id, over = {}) => ({ id, order_code: `SKY-${id}`, status: "pending_payment", payment_method: "qris_gopay", tg_pending_notified_at: null, created_at: T, ...over });
const cart = (c, n, at = T) => Array.from({ length: n }, (_, i) => row(`${c}${i + 1}`, { cart_id: `${c}1`, cart_index: i + 1, cart_size: n, created_at: at }));
function seed(rows) {
  db.tables.orders.length = 0;
  db.tables.orders.push(...rows);
  cards.length = 0;
  failFor = null;
  _setLastSeenForTest("2026-12-19T09:00:00.000Z");
}

test("keranjang 20 baris + order lain ber-created_at sama: SATU kartu keranjang, tidak ada yang terlewat", async () => {
  // Dulu: created_at > penanda + limit 20 → baris keranjang memenuhi halaman, order lain
  // ber-timestamp sama tidak pernah diumumkan.
  seed([...cart("a", 20), row("s1"), row("s2"), ...cart("b", 3)]);
  await _pollNewPendingOrders();
  assert.deepEqual(cards.slice().sort(), ["SKY-a1", "SKY-b1", "SKY-s1", "SKY-s2"]);
  assert.equal(db.tables.orders.filter((r) => !r.tg_pending_notified_at).length, 0);
  await _pollNewPendingOrders();
  assert.equal(cards.length, 4); // putaran berikutnya tidak mengulang
});

test("order baru dengan created_at SAMA dengan penanda terakhir tetap diumumkan (gte)", async () => {
  seed([row("s1")]);
  await _pollNewPendingOrders();
  assert.deepEqual(cards, ["SKY-s1"]);
  db.tables.orders.push(row("s2"), ...cart("c", 2)); // timestamp sama persis, masuk belakangan
  await _pollNewPendingOrders();
  assert.deepEqual(cards.slice().sort(), ["SKY-c1", "SKY-s1", "SKY-s2"]);
});

test("kartu gagal terkirim → dicoba lagi putaran berikutnya; order lain tidak tertahan", async () => {
  seed([...cart("a", 3), row("s1")]);
  failFor = "a1";
  await _pollNewPendingOrders();
  assert.deepEqual(cards, ["SKY-s1"]);
  failFor = null;
  await _pollNewPendingOrders();
  assert.deepEqual(cards, ["SKY-s1", "SKY-a1"]);
});

test("order wallet & order tunggal: perilaku lama (wallet tidak diumumkan)", async () => {
  seed([row("w1", { payment_method: "wallet" }), row("s1")]);
  await _pollNewPendingOrders();
  assert.deepEqual(cards, ["SKY-s1"]);
});
