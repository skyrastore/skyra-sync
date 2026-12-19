// H2 (17/12/2026): pembeli membatalkan order Heart/Joki yang belum dibayar lalu tetap
// membayar QR yang tersimpan.
//   (a) /gopay/notify: tidak dikonfirmasi otomatis, alert menyebut kode ordernya;
//   (b) confirm_paid menerima order itu, antrean kembali "waiting" (baris yang sama);
//   batal oleh admin / pernah dibayar / di-refund tetap ditolak.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [], admin_audit_log: [], heart_orders: [], jsky_orders: [], jsky_credentials: [], gopay_mutations: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", { namedExports: { pushOrderToSheet: async () => {}, fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {} } });
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const tg = [];
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: async (o) => { tg.push(`paid:${o.order_code}`); },
    notifyFulfilled: async () => {},
    notifyFailed: async () => {},
    notifyRefunded: async () => {},
    notifyAdmin: async () => {},
    renderCancelledCard: async () => {},
    renderProcessingCard: async () => {},
    buildInvoiceWaUrl: () => "https://wa.me/x",
    isInternationalPayment: () => false,
    keepsPaymentMethodOnConfirm: () => true,
    refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const { ORDER_ACTIONS, _drainSideEffects } = await import("../src/order-actions.js");
const { buyerCancelledUnpaid, isBuyerCancelAudit, neverPaidCancelled } = await import("../src/buyer-cancelled.js");
const { reviveServiceQueue } = await import("../src/revive-service-queue.js");
const { makeGopayNotifyHandler, _resetGuardsForTest, decideGopayMatch } = await import("../src/gopay-notify.js");

const actor = { user_id: null, label: "test" };
const NOW = new Date().toISOString();
const buyerAudit = (orderId, kind = "heart") => ({
  admin_label: "buyer", source: `${kind === "heart" ? "heart" : "jsky"}_buyer`, action: `${kind === "heart" ? "heart" : "jsky"}_buyer_cancel`,
  order_id: orderId, before: { status: "pending_payment" }, after: { status: "cancelled" },
});
const order = (id, over = {}) => ({
  id, order_code: `SKY-${id}`, status: "cancelled", game_slug: "heart-sky-service", payment_method: "qris_gopay",
  total_idr: 50123, paid_at: null, refunded_at: null, created_at: NOW, custom_data: {}, ...over,
});
function seed({ orders = [], audits = [], heart = [], jsky = [], creds = [] }) {
  for (const k of Object.keys(db.tables)) db.tables[k].length = 0;
  db.tables.orders.push(...orders);
  db.tables.admin_audit_log.push(...audits);
  db.tables.heart_orders.push(...heart);
  db.tables.jsky_orders.push(...jsky);
  db.tables.jsky_credentials.push(...creds);
  tg.length = 0;
}

test("sinyal: status cancelled + belum pernah dibayar/refund + baris audit batal oleh pembeli", async () => {
  assert.equal(neverPaidCancelled(order("a")), true);
  assert.equal(neverPaidCancelled(order("a", { paid_at: NOW })), false);
  assert.equal(neverPaidCancelled(order("a", { refunded_at: NOW })), false);
  assert.equal(neverPaidCancelled(order("a", { status: "expired" })), false);
  assert.equal(isBuyerCancelAudit(buyerAudit("a")), true);
  assert.equal(isBuyerCancelAudit(buyerAudit("a", "joki")), true);
  assert.equal(isBuyerCancelAudit({ ...buyerAudit("a"), source: "panel" }), false, "source admin tidak dihitung");
  assert.equal(isBuyerCancelAudit({ ...buyerAudit("a"), action: "cancel_pending" }), false);
  assert.equal(isBuyerCancelAudit({ ...buyerAudit("a"), before: { status: "paid" } }), false);

  seed({ orders: [order("a"), order("b"), order("c", { paid_at: NOW })], audits: [buyerAudit("a"), { ...buyerAudit("b"), source: "panel", action: "cancel_pending" }, buyerAudit("c")] });
  assert.equal(await buyerCancelledUnpaid(db.tables.orders[0], db), true);
  assert.equal(await buyerCancelledUnpaid(db.tables.orders[1], db), false, "batal oleh admin");
  assert.equal(await buyerCancelledUnpaid(db.tables.orders[2], db), false, "pernah dibayar");
  assert.equal(await buyerCancelledUnpaid(order("zzz"), db), false, "tanpa baris audit → bukan batal pembeli");
  assert.equal(await buyerCancelledUnpaid(order("a"), null), false);
  const broken = { from: () => { throw new Error("db down"); } };
  assert.equal(await buyerCancelledUnpaid(order("a"), broken), false, "gagal baca → aman (false)");
});

test("confirm_paid: order Heart batal-oleh-pembeli → paid, antrean yang sama kembali waiting, idempoten", async () => {
  seed({
    orders: [order("h1")],
    audits: [buyerAudit("h1")],
    heart: [{ order_id: "h1", queue_status: "cancelled", worker_id: null }, { order_id: "other", queue_status: "cancelled", worker_id: null }],
  });
  const r = await ORDER_ACTIONS.confirm_paid("h1", "", actor);
  assert.equal(r.ok, true, r.message);
  assert.equal(r.order.status, "paid");
  await _drainSideEffects();
  const o = db.tables.orders[0];
  assert.equal(o.status, "paid");
  assert.ok(o.paid_at);
  assert.equal(db.tables.heart_orders.length, 2, "tidak ada baris antrean baru");
  assert.deepEqual(db.tables.heart_orders[0], { order_id: "h1", queue_status: "waiting", worker_id: null });
  assert.equal(db.tables.heart_orders[1].queue_status, "cancelled", "order lain tidak disentuh");
  assert.equal(db.tables.admin_audit_log.filter((a) => a.action === "confirm_paid").length, 1);
  assert.deepEqual(tg, ["paid:SKY-h1"]);

  // Klik kedua: sudah dibayar → ok, tanpa efek samping / audit kedua, antrean tidak diubah lagi.
  db.tables.heart_orders[0].queue_status = "running";
  db.tables.heart_orders[0].worker_id = "w1";
  const r2 = await ORDER_ACTIONS.confirm_paid("h1", "", actor);
  assert.equal(r2.ok, true);
  assert.match(r2.message, /Sudah dibayar/);
  await _drainSideEffects();
  assert.equal(db.tables.heart_orders[0].queue_status, "running");
  assert.equal(db.tables.heart_orders[0].worker_id, "w1");
  assert.equal(db.tables.admin_audit_log.filter((a) => a.action === "confirm_paid").length, 1);
  assert.deepEqual(tg, ["paid:SKY-h1"]);
});

test("confirm_paid: batal oleh admin / pernah dibayar / di-refund / tanpa jejak audit tetap DITOLAK", async () => {
  seed({
    orders: [order("adm"), order("paid", { paid_at: NOW }), order("ref", { refunded_at: NOW }), order("noaudit")],
    audits: [{ ...buyerAudit("adm"), source: "panel", action: "cancel_pending", admin_label: "admin" }, buyerAudit("paid"), buyerAudit("ref")],
    heart: [{ order_id: "adm", queue_status: "cancelled" }, { order_id: "paid", queue_status: "cancelled" }, { order_id: "ref", queue_status: "cancelled" }, { order_id: "noaudit", queue_status: "cancelled" }],
  });
  for (const id of ["adm", "paid", "ref", "noaudit"]) {
    const r = await ORDER_ACTIONS.confirm_paid(id, "", actor);
    assert.equal(r.ok, false, id);
    assert.equal(r.status, 409, id);
    assert.match(r.message, /status: cancelled/, id);
  }
  await _drainSideEffects();
  assert.ok(db.tables.orders.every((o) => o.status === "cancelled"));
  assert.ok(db.tables.heart_orders.every((h) => h.queue_status === "cancelled"));
  assert.deepEqual(tg, []);
});

test("confirm_paid: pending & expired tetap seperti semula (antrean tidak disentuh)", async () => {
  seed({
    orders: [order("p", { status: "pending_payment" }), order("e", { status: "expired" })],
    heart: [{ order_id: "p", queue_status: "waiting" }, { order_id: "e", queue_status: "waiting" }],
  });
  for (const id of ["p", "e"]) {
    const r = await ORDER_ACTIONS.confirm_paid(id, "", actor);
    assert.equal(r.ok, true, id);
    assert.equal(r.order.status, "paid");
  }
  await _drainSideEffects();
  assert.ok(db.tables.heart_orders.every((h) => h.queue_status === "waiting"));
});

test("reviveServiceQueue Joki: antrean kembali waiting + jadwal hapus kredensial dibatalkan (yang sudah terhapus tidak disentuh)", async () => {
  seed({
    jsky: [{ order_id: "j1", queue_status: "cancelled" }, { order_id: "j2", queue_status: "cancelled" }, { order_id: "j3", queue_status: "running" }],
    creds: [
      { order_id: "j1", ciphertext: "v1:x", purge_after: NOW, purged_at: null },
      { order_id: "j2", ciphertext: null, purge_after: NOW, purged_at: NOW },
      { order_id: "j3", ciphertext: "v1:y", purge_after: NOW, purged_at: null },
    ],
  });
  for (const id of ["j1", "j2", "j3"]) await reviveServiceQueue(id, db);
  assert.deepEqual(db.tables.jsky_orders.map((j) => j.queue_status), ["waiting", "waiting", "running"]);
  assert.equal(db.tables.jsky_credentials[0].purge_after, null);
  assert.equal(db.tables.jsky_credentials[1].purge_after, NOW, "sudah terhapus → dibiarkan");
  assert.equal(db.tables.jsky_credentials[2].purge_after, NOW, "antrean tidak cancelled → dibiarkan");
});

// ── (a) /gopay/notify ──
process.env.GOPAY_NOTIFY_SECRET = "s3cret";
process.env.GOPAY_STORE_NAME = "Skyra Store";
// Stub query: filter eq/in/gte + .or() milik pencarian utama (pending / expired).
function stubDb(orders, audits) {
  const inserts = [];
  const from = (table) => {
    if (table === "gopay_mutations") {
      const sel = {};
      for (const m of ["select", "gte", "limit", "eq"]) sel[m] = () => sel;
      sel.then = (res) => Promise.resolve({ data: [], error: null }).then(res);
      return { insert: async (row) => { inserts.push(row); return { error: null }; }, select: () => sel };
    }
    const src = table === "admin_audit_log" ? audits : orders;
    const q = { _f: [] };
    for (const m of ["select", "eq", "gte", "lte", "or", "limit", "in", "is"]) q[m] = (...a) => { q._f.push([m, a]); return q; };
    q.then = (res) => {
      let rows = src.filter((o) => q._f.filter(([m]) => m === "eq").every(([, [k, v]]) => String(o[k]) === String(v)));
      // .is(kolom, null) — dipakai pencocokan QRIS yang sadar keranjang (cart_id is null).
      for (const [, [k, v]] of q._f.filter(([m]) => m === "is")) rows = rows.filter((o) => (v === null ? o[k] == null : o[k] === v));
      for (const [, [k, vs]] of q._f.filter(([m]) => m === "in")) rows = rows.filter((o) => vs.includes(o[k]));
      for (const [, [k, v]] of q._f.filter(([m]) => m === "gte")) rows = rows.filter((o) => o[k] == null || o[k] >= v);
      for (const [, [k, v]] of q._f.filter(([m]) => m === "lte")) rows = rows.filter((o) => o[k] <= v);
      if (q._f.some(([m]) => m === "or")) rows = rows.filter((o) => ["pending_payment", "expired"].includes(o.status));
      return Promise.resolve({ data: rows, error: null }).then(res);
    };
    return q;
  };
  return { from, inserts };
}
function gopay(orders, audits = []) {
  _resetGuardsForTest();
  const sb = stubDb(orders, audits);
  const alerts = [];
  const confirmed = [];
  const h = makeGopayNotifyHandler({
    supabase: sb,
    confirmPaid: async (id) => { confirmed.push(id); return { ok: true }; },
    notifyAdmin: async (t) => alerts.push(t),
    respond: (_res, status, body) => ({ status, body }),
  });
  const send = (amount) => {
    const r = Readable.from([Buffer.from(JSON.stringify({ title: "Pembayaran QRIS diterima", text: `Rp${amount.toLocaleString("id-ID")} di Skyra Store`, app: "GoPay Merchant", posted_at: String(Math.random()) }))]);
    r.headers = { "x-skyra-key": "s3cret", "content-type": "application/json" };
    return h(r, {});
  };
  return { send, sb, alerts, confirmed };
}

test("gopay: uang masuk cocok dengan order batal-oleh-pembeli → TIDAK dikonfirmasi, alert menyebut kodenya", async () => {
  const { send, sb, alerts, confirmed } = gopay([order("h1")], [buyerAudit("h1")]);
  const r = await send(50123);
  assert.equal(r.body.matched, false);
  assert.deepEqual(r.body.cancelled, ["SKY-h1"]);
  assert.deepEqual(confirmed, []);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /cocok dengan order <code>SKY-h1<\/code> yang sudah DIBATALKAN pembeli/);
  assert.match(alerts[0], /konfirmasi manual .* atau refund/);
  assert.doesNotMatch(alerts[0], /tidak cocok dengan order web mana pun/);
  assert.equal(sb.inserts[0].result, "unmatched");
  assert.deepEqual(sb.inserts[0].candidates, [{ order_code: "SKY-h1", total_idr: 50123, status: "cancelled" }]);
});

test("gopay: batal oleh admin / pernah dibayar / di-refund / batal lama / nominal beda → tetap 'tidak cocok'", async () => {
  const old = new Date(Date.now() - 25 * 3600_000).toISOString();
  const cases = [
    [[order("adm")], [{ ...buyerAudit("adm"), source: "panel", action: "cancel_pending" }]],
    [[order("paid", { paid_at: NOW })], [buyerAudit("paid")]],
    [[order("ref", { refunded_at: NOW })], [buyerAudit("ref")]],
    [[order("old", { created_at: old })], [buyerAudit("old")]],
    [[order("amt", { total_idr: 50124 })], [buyerAudit("amt")]],
    [[order("ipaymu", { payment_method: "paypal" })], [buyerAudit("ipaymu")]],
  ];
  for (const [orders, audits] of cases) {
    const { send, alerts, confirmed } = gopay(orders, audits);
    const r = await send(50123);
    assert.equal(r.body.matched, false, orders[0].id);
    assert.equal(r.body.cancelled, undefined, orders[0].id);
    assert.deepEqual(confirmed, [], orders[0].id);
    assert.match(alerts.join("\n"), /tidak cocok dengan order web mana pun/, orders[0].id);
  }
});

test("gopay: pending tetap auto-konfirmasi, expired tetap alert KEDALUWARSA (tidak berubah)", async () => {
  const a = gopay([order("p", { status: "pending_payment" })]);
  const ra = await a.send(50123);
  assert.equal(ra.body.matched, true);
  assert.deepEqual(a.confirmed, ["p"]);
  // Order pending + order batal-oleh-pembeli bernominal sama: pending tetap dikonfirmasi.
  const b = gopay([order("p", { status: "pending_payment" }), order("c")], [buyerAudit("c")]);
  assert.equal((await b.send(50123)).body.matched, true);
  assert.deepEqual(b.confirmed, ["p"]);
  const e = gopay([order("e", { status: "expired" })]);
  const re = await e.send(50123);
  assert.equal(re.body.expired, "SKY-e");
  assert.deepEqual(e.confirmed, []);
  assert.match(e.alerts[0], /KEDALUWARSA/);
  assert.deepEqual(decideGopayMatch([{ id: "x", status: "cancelled" }]), { action: "none" });
});

test("QC: reviveServiceQueue melaporkan kegagalan update antrean (bukan diam)", async () => {
  const { reviveServiceQueue } = await import("../src/revive-service-queue.js");
  const mk = (behaviour) => ({
    from: (table) => ({
      update: () => ({
        eq: () => ({
          eq: () => ({ select: async () => behaviour(table) }),
          is: async () => ({ error: null }),
        }),
      }),
    }),
  });
  const failed = await reviveServiceQueue("o1", mk((t) => (t === "heart_orders" ? { data: null, error: { message: "boom" } } : { data: [], error: null })));
  assert.deepEqual(failed.failed, ["heart_orders"]);
  assert.deepEqual(failed.revived, []);
  const okRes = await reviveServiceQueue("o1", mk((t) => (t === "heart_orders" ? { data: [{ order_id: "o1" }], error: null } : { data: [], error: null })));
  assert.deepEqual(okRes.revived, ["heart_orders"]);
  assert.deepEqual(okRes.failed, []);
});
