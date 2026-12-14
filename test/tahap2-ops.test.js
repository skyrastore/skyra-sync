// Perbaikan tahap 2 (14/12/2026) — aksi admin non-Heart: voucher (#11), order manual
// idempoten + batas nominal (#12), input saldo real (#13), lost update gifter/joki add-on (#14).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [], admin_audit_log: [], vouchers: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const balanceCalls = [];
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async (p) => (balanceCalls.push(p), { success: true, data: {} }) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 1 } });
mock.module("../src/sheet-sync.js", {
  namedExports: {
    pullPricelist: async () => ({ success: true }),
    pushOrderToSheet: async () => {},
    fetchGifters: async () => ({ gifters: [{ name: "NAT", sisa_usd: 10 }, { name: "SELRA", sisa_usd: 10 }, { name: "VOLTA", sisa_usd: 10 }] }),
    pokeStockRecompute: async () => {},
  },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });
const noop = async () => {};
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: noop, notifyFulfilled: noop, notifyFailed: noop, notifyRefunded: noop, notifyAdmin: noop,
    renderCancelledCard: noop, renderProcessingCard: noop, buildInvoiceWaUrl: () => null,
    isInternationalPayment: () => false, keepsPaymentMethodOnConfirm: () => true, refundBreakdown: () => ({ fee: 0, net: 0 }),
  },
});

const { handleOps, VOUCHER_PCT_MAX_ADMIN } = await import("../src/admin-ops.js");
const M = await import("../src/manual-order.js");
const { ORDER_ACTIONS, _drainSideEffects } = await import("../src/order-actions.js");
const actor = { user_id: "a-1", label: "admin@mail" };
const notOwner = { isOwner: async () => false };
const owner = { isOwner: async () => true };

// ═══ #11 voucher ═══════════════════════════════════════════
test("#11 voucher: persen >50 hanya owner, potongan tetap ≤ min belanja, max_uses opsional", async () => {
  assert.equal(VOUCHER_PCT_MAX_ADMIN, 50);
  const ok50 = await handleOps("ops_voucher_create", { code: "PAS50", min: 100000, pct: 50, days: 7 }, actor, notOwner);
  assert.equal(ok50.ok, true, ok50.message);
  const big = await handleOps("ops_voucher_create", { code: "BESAR", min: 100000, pct: 60 }, actor, notOwner);
  assert.deepEqual([big.ok, big.status], [false, 403]);
  assert.match(big.message, /di atas 50% hanya bisa dibuat owner/);
  assert.equal((await handleOps("ops_voucher_create", { code: "BESAR", min: 100000, pct: 60 }, actor, owner)).ok, true);

  const over = await handleOps("ops_voucher_create", { code: "POT1", type: "fixed", min: 20000, amount: 25000 }, actor, notOwner);
  assert.equal(over.ok, false);
  assert.match(over.message, /tidak boleh melebihi minimal belanja/);
  const fx = await handleOps("ops_voucher_create", { code: "POT2", type: "fixed", min: 50000, amount: 10000, max_uses: 100 }, actor, notOwner);
  assert.equal(fx.ok, true, fx.message);
  const v = db.tables.vouchers.find((x) => x.code === "POT2");
  assert.deepEqual([v.discount_type, v.discount_value, v.max_uses, v.min_purchase_idr], ["fixed", 10000, 100, 50000]);
  assert.equal(db.tables.vouchers.find((x) => x.code === "PAS50").max_uses, null);
  for (const bad of [{ max_uses: -1 }, { max_uses: "abc" }, { max_uses: 1.5 }, { pct: "10abc" }, { min: "" }]) {
    const r = await handleOps("ops_voucher_create", { code: "BAD1", min: 100000, pct: 10, ...bad }, actor, notOwner);
    assert.equal(r.ok, false, JSON.stringify(bad));
  }
});

// ═══ #12 order manual idempoten + batas nominal ═════════════
const CATALOG = [{ label: "Netflix | Monthly Semi Private", harga: 40000, harga_vip: 0, need_gifter: false }];
const sheet = { fetchManualSheet: async () => ({ success: true, catalog: CATALOG, gifters: [] }), push: async () => ({ success: true }) };
const form = { label: "Netflix | Monthly Semi Private", nama: "zizi", metode: "QRIS", nominal: 40000 };

test("#12 manual_create: client_req_id sama → order yang sama, tidak dobel", async () => {
  db.tables.orders.length = 0;
  const pushes = [];
  const deps = { ...sheet, push: async (o) => (pushes.push(o.order_code), { success: true }) };
  const req = "3f2b8c1e-0d4a-4c7e-9b1a-2a6c5e7d8f90";
  const a = await M.handleManual("manual_create", { ...form, client_req_id: req }, actor, deps);
  const b = await M.handleManual("manual_create", { ...form, client_req_id: req.toUpperCase() }, actor, deps);
  assert.equal(a.ok && b.ok, true);
  assert.equal(b.order.order_code, a.order.order_code);
  assert.equal(b.data.duplicate, true);
  assert.match(b.message, /sudah tersimpan sebelumnya/);
  assert.equal(db.tables.orders.length, 1);
  assert.equal(db.tables.orders[0].manual_meta.client_req_id, req);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(pushes, [a.order.order_code]); // baris sheet hanya sekali
  // id lain = order baru; id rusak ditolak
  const c = await M.handleManual("manual_create", { ...form, client_req_id: "1f2b8c1e-0d4a-4c7e-9b1a-2a6c5e7d8f90" }, actor, deps);
  assert.notEqual(c.order.order_code, a.order.order_code);
  assert.equal((await M.handleManual("manual_create", { ...form, client_req_id: "x" }, actor, deps)).status, 400);
});

test("#12 manual_create: balapan insert (unique violation) → kembalikan order pemenang", async () => {
  db.tables.orders.length = 0;
  const req = "4f2b8c1e-0d4a-4c7e-9b1a-2a6c5e7d8f90";
  const winner = { id: "w-1", order_code: "MN-WIN", status: "paid", total_idr: 40000, order_source: "manual", manual_meta: { client_req_id: req, received_idr: 40000 } };
  const realFrom = db.from;
  let firstSelect = true;
  const raceDb = {
    ...db,
    from(t) {
      const q = realFrom(t);
      if (t !== "orders") return q;
      const origMaybe = q.maybeSingle;
      q.maybeSingle = () => {
        if (firstSelect) { firstSelect = false; return Promise.resolve({ data: null, error: null }); } // belum ada
        db.tables.orders.push(winner); // pemenang masuk duluan
        return origMaybe();
      };
      q.insert = () => ({ select: () => ({ single: async () => ({ data: null, error: { code: "23505", message: "duplicate key value violates unique constraint orders_manual_client_req_key" } }) }) });
      return q;
    },
  };
  const r = await M.handleManual("manual_create", { ...form, client_req_id: req }, actor, { ...sheet, supabase: raceDb });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.order.order_code, "MN-WIN");
});

test("#12 batas atas nominal: Rp50 jt / $5.000", () => {
  assert.equal(M.receivedIdr("BCA", 50_000_000), 50_000_000);
  assert.throws(() => M.receivedIdr("BCA", 50_000_001), /maksimal Rp50\.000\.000/);
  assert.throws(() => M.receivedIdr("QRIS", 400_000_000), /maksimal/);
  assert.equal(M.receivedIdr("PAYPAL", 5000), 85_000_000);
  assert.throws(() => M.receivedIdr("PAYPAL", 5000.01), /PayPal maksimal \$5,000/);
});

test("#12 migrasi indeks unik client_req_id (PGlite) + rollback", async (t) => {
  let PGlite;
  try { ({ PGlite } = await import("@electric-sql/pglite")); } catch { return t.skip("PGlite tidak ada"); }
  const dir = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
  const mig = path.join(dir, "migrations/2026121403_manual_order_idempotency.sql");
  assert.ok(fs.existsSync(mig), "migrasi 2026121403 harus ada");
  const pg = new PGlite();
  await pg.exec(`create table public.orders (id serial primary key, order_code text, order_source text default 'web', manual_meta jsonb);`);
  await pg.exec(fs.readFileSync(mig, "utf8"));
  await pg.exec(fs.readFileSync(mig, "utf8"));
  await pg.query(`insert into orders (order_code, order_source, manual_meta) values ('A','manual','{"client_req_id":"k1"}'), ('B','manual','{}'), ('C','manual','{}'), ('D','web','{"client_req_id":"k1"}')`);
  await assert.rejects(pg.query(`insert into orders (order_code, order_source, manual_meta) values ('E','manual','{"client_req_id":"k1"}')`), /orders_manual_client_req_key/);
  await pg.exec(fs.readFileSync(path.join(dir, "rollback/2026121403_manual_order_idempotency_rollback.sql"), "utf8"));
  await pg.query(`insert into orders (order_code, order_source, manual_meta) values ('E','manual','{"client_req_id":"k1"}')`);
});

// ═══ #13 saldo real ════════════════════════════════════════
test("#13 ops_balance_update: NaN/negatif ditolak dengan nama field, tidak dikirim ke Sheet", async () => {
  balanceCalls.length = 0;
  const cases = [
    [{ gifters: [{ name: "NAT", saldo_usd: "abc" }] }, /Saldo NAT: bukan angka/],
    [{ gifters: [{ name: "NAT", saldo_usd: -1 }] }, /Saldo NAT: tidak boleh negatif/],
    [{ login_usd: "12x" }, /Saldo iTunes \(login\): bukan angka/],
    [{ roblox_usd: -0.5 }, /Saldo Xbox \(Roblox\): tidak boleh negatif/],
    [{ gifters: [{ name: "NAT", saldo_usd: "5" }], login_usd: "NaN" }, /Saldo iTunes/],
    [{ gifters: [{ name: "", saldo_usd: 5 }] }, /gifter tanpa nama/],
  ];
  for (const [p, re] of cases) {
    const r = await handleOps("ops_balance_update", p, actor);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.match(r.message, /^Belum disimpan — /);
    assert.match(r.message, re);
  }
  assert.equal(balanceCalls.length, 0);
  const ok = await handleOps("ops_balance_update", { gifters: [{ name: "NAT", saldo_usd: "12,5" }], login_usd: "", roblox_usd: "0" }, actor);
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(balanceCalls[0], { gifters: [{ name: "NAT", saldo_usd: 12.5 }], login_usd: null, roblox_usd: 0 });
});

// ═══ #14 lost update change_gifter / addon_joki ═════════════
const OID = "33333333-3333-4333-8333-333333333333";
function resetOrder(cd = {}) {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: OID, order_code: "SKY-1", status: "paid", game_slug: "sky-via-gift", order_source: "web", custom_data: { gifter_code: "NAT", addon_friendship_opened: true, ...cd } });
}
// Admin lain menulis di antara load() dan update.
function raceOnce(mutate) {
  const realFrom = db.from;
  let done = false;
  db.from = (t) => {
    const q = realFrom(t);
    if (t === "orders" && !done) {
      const orig = q.maybeSingle;
      q.maybeSingle = async () => {
        const r = await orig();
        if (!done) { done = true; mutate(db.tables.orders[0]); }
        return r;
      };
    }
    return q;
  };
  return () => { db.from = realFrom; };
}

test("#14 change_gifter: nilai lama dari panel beda → tolak; ditimpa admin lain di tengah → tolak", async () => {
  resetOrder();
  const stale = await ORDER_ACTIONS.change_gifter(OID, "VOLTA", actor, { expect: "SELRA" });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /sudah diganti admin lain \(sekarang NAT\)/);
  assert.equal(db.tables.orders[0].custom_data.gifter_code, "NAT");

  resetOrder();
  const restore = raceOnce((o) => { o.custom_data = { ...o.custom_data, gifter_code: "SELRA" }; });
  try {
    const r = await ORDER_ACTIONS.change_gifter(OID, "VOLTA", actor, { expect: "NAT" });
    assert.equal(r.ok, false);
    assert.match(r.message, /muat ulang/);
    assert.equal(db.tables.orders[0].custom_data.gifter_code, "SELRA");
  } finally { restore(); }

  resetOrder();
  const ok = await ORDER_ACTIONS.change_gifter(OID, "VOLTA", actor, { expect: "NAT" });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(db.tables.orders[0].custom_data.gifter_code, "VOLTA");
  await _drainSideEffects?.();
});

test("#14 addon_joki: tidak menimpa gifter yang baru diganti admin lain", async () => {
  resetOrder();
  const restore = raceOnce((o) => { o.custom_data = { ...o.custom_data, gifter_code: "SELRA" }; });
  try {
    const r = await ORDER_ACTIONS.addon_joki(OID, "on", actor);
    assert.equal(r.ok, false);
    assert.match(r.message, /muat ulang/);
    assert.equal(db.tables.orders[0].custom_data.gifter_code, "SELRA"); // tidak kembali ke NAT
    assert.equal(db.tables.orders[0].custom_data.addon_joki_at, undefined);
  } finally { restore(); }
  // Admin lain sudah menandai duluan → idempoten "sudah".
  resetOrder();
  const restore2 = raceOnce((o) => { o.custom_data = { ...o.custom_data, addon_joki_at: "2026-12-14T01:00:00.000Z" }; });
  try {
    const r = await ORDER_ACTIONS.addon_joki(OID, "on", actor);
    assert.equal(r.ok, true);
    assert.match(r.message, /Sudah ditandai/);
  } finally { restore2(); }
  resetOrder();
  assert.equal((await ORDER_ACTIONS.addon_joki(OID, "on", actor)).ok, true);
  assert.ok(db.tables.orders[0].custom_data.addon_joki_at);
  assert.equal((await ORDER_ACTIONS.addon_joki(OID, "off", actor)).ok, true);
  assert.equal(db.tables.orders[0].custom_data.addon_joki_at, undefined);
});

test("#14 admin-api meneruskan expect ke aksi order", () => {
  const src = fs.readFileSync(new URL("../src/admin-api.js", import.meta.url), "utf8");
  assert.match(src, /fn\(id, extra, actor, \{ expect \}\)/);
});
