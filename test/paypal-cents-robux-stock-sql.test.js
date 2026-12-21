// Migrasi web 2026122120 (sen unik PayPal) + 2026122130 (stok Robux sendiri) di PGlite.
// Jalan: JOKI_MIGRATION_DIR=../skyra-marketplace/supabase npm test
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG_CART = path.join(DIR, "migrations/2026121910_cart_checkout.sql");
const MIG_PP = path.join(DIR, "migrations/2026122120_paypal_unique_cents.sql");
const MIG_RBX = path.join(DIR, "migrations/2026122130_robux_own_stock.sql");
const RB_PP = path.join(DIR, "rollback/2026122120_paypal_unique_cents_rollback.sql");
const RB_RBX = path.join(DIR, "rollback/2026122130_robux_own_stock_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite ? "PGlite tidak terpasang" : ![MIG_CART, MIG_PP, MIG_RBX].every((f) => fs.existsSync(f)) ? "migrasi web tidak ada (JOKI_MIGRATION_DIR)" : false;

async function freshDb() {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = new PGlite();
  await db.exec(S.PGLITE_STUB);
  await db.exec(`
    alter table public.orders add column if not exists friend_added_at timestamptz;
    alter table public.orders add column if not exists scheduled_send_at timestamptz;
    alter table public.orders add column if not exists doku_channel text;
    create table public.wallets (user_id uuid primary key, balance_idr bigint not null default 0, updated_at timestamptz default now());
    drop table if exists public.wallet_tx;
    create table public.wallet_tx (id bigserial primary key, user_id uuid, tx_type text, amount_idr bigint, balance_after bigint, description text,
      related_order_id uuid references public.orders(id) on delete set null, midtrans_order_id text, created_at timestamptz default now());
    create or replace function public.apply_wallet_tx(p_user_id uuid, p_tx_type text, p_amount_idr bigint, p_description text, p_related_order_id uuid default null, p_midtrans_order_id text default null)
    returns jsonb language plpgsql as $f$ begin return jsonb_build_object('ok', true); end $f$;
    create or replace function public.generate_order_code() returns text language sql as $f$ select 'SKY-X-' || upper(substr(md5(random()::text), 1, 6)) $f$;
    create table if not exists public.wallet_topups (midtrans_order_id text primary key, user_id uuid, amount_idr bigint not null check (amount_idr > 0),
      status text not null default 'pending' check (status in ('pending','paid','failed','expired')), payment_method text, payment_meta jsonb, created_at timestamptz default now());
  `);
  await db.exec(fs.readFileSync(MIG_CART, "utf8"));
  await db.exec(fs.readFileSync(MIG_PP, "utf8"));
  await db.exec(fs.readFileSync(MIG_RBX, "utf8"));
  return db;
}

let n = 0;
const id = () => `bbbbbbbb-0000-4000-8000-${String(++n).padStart(12, "0")}`;
async function order(db, o = {}) {
  const oid = o.id || id();
  await db.query(
    `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method, status, payment_meta, qty,
       cart_id, cart_index, cart_size, cart_code, cart_total_idr)
     values ($1,$2,$3,'G',$4,1,$5,$5,'08',$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [oid, o.code || `SKY-${oid.slice(-6)}`, o.slug || "sky-via-id", o.product || "P", o.total || 1000, o.method || "paypal", o.status || "pending_payment",
      o.meta === undefined ? null : JSON.stringify(o.meta), o.qty || 1, o.cart_id || null, o.cart_index || null, o.cart_size || null, o.cart_code || null, o.cart_total || null],
  );
  return oid;
}
const err = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
};

// ── PayPal ────────────────────────────────────────────────────

test("PayPal SQL: dua tagihan pending dengan nominal sama ditolak 23505 (order, keranjang, top up, lintas tabel)", { skip }, async () => {
  const db = await freshDb();
  await db.exec(fs.readFileSync(MIG_PP, "utf8")); // idempoten
  await order(db, { meta: { usd_total: 10.23, usd_unique_cents: 23 } });
  let e = await err(order(db, { meta: { usd_total: "10.23" } }));
  assert.equal(e?.code, "23505");
  assert.match(e.message, /paypal/);
  // nominal lain → boleh; Wise / QRIS tidak tersentuh
  await order(db, { meta: { usd_total: 10.24 } });
  await order(db, { method: "wise", meta: { usd_total: 10.23 } });
  // keranjang: nominal tagihan = payment_meta.cart.usd_total di baris 1; baris 2 tidak dihitung
  const cid = id();
  await order(db, { id: cid, cart_id: cid, cart_index: 1, cart_size: 2, cart_code: "C1", cart_total: 2000, meta: { usd_total: 4, cart: { usd_total: 12.5 } } });
  await order(db, { cart_id: cid, cart_index: 2, cart_size: 2, cart_code: "C1", cart_total: 2000, meta: { usd_total: 10.23 } });
  e = await err(order(db, { meta: { usd_total: 12.5 } }));
  assert.equal(e?.code, "23505");
  // top up: bentrok dengan order pending → ditolak; nominal bebas → boleh
  e = await err(db.query(`insert into public.wallet_topups (midtrans_order_id, amount_idr, payment_method, payment_meta) values ('W1', 10000, 'paypal', '{"usd_total":10.24}')`));
  assert.equal(e?.code, "23505");
  await db.query(`insert into public.wallet_topups (midtrans_order_id, amount_idr, payment_method, payment_meta) values ('W2', 10000, 'paypal', '{"usd_total":11.01}')`);
  e = await err(order(db, { meta: { usd_total: 11.01 } }));
  assert.equal(e?.code, "23505", "order baru tidak boleh menyamai top up pending");
  e = await err(db.query(`insert into public.wallet_topups (midtrans_order_id, amount_idr, payment_method, payment_meta) values ('W3', 10000, 'paypal', '{"usd_total":11.01}')`));
  assert.equal(e?.code, "23505");
  // top up pending > 24 jam (tidak ada expirer) tidak mengunci nominal
  await db.exec(`update public.wallet_topups set created_at = now() - interval '25 hours' where midtrans_order_id = 'W2'`);
  await order(db, { meta: { usd_total: 11.01 } });
  // setelah dibayar / kedaluwarsa nominal bebas lagi (dihindari di aplikasi, bukan di DB)
  await db.exec(`update public.orders set status = 'expired' where payment_meta->>'usd_total' = '10.23' and payment_method = 'paypal' and cart_id is null`);
  await order(db, { meta: { usd_total: 10.23 } });
});

test("PayPal SQL: rollback bersih", { skip }, async () => {
  const db = await freshDb();
  await db.exec(fs.readFileSync(RB_PP, "utf8"));
  await order(db, { meta: { usd_total: 5 } });
  await order(db, { meta: { usd_total: 5 } });
  const left = (await db.query(`select count(*)::int c from pg_proc where proname in ('paypal_amount_guard','paypal_payable_cents')`)).rows[0].c;
  assert.equal(left, 0);
});

// ── Robux stok sendiri ───────────────────────────────────────

const rbx = (db, product, o = {}) => order(db, { slug: "roblox-username", product, method: "qris_gopay", meta: { method: "qris_gopay" }, total: o.total || 100000 + ++n, ...o });
const pay = (db, oid) => db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [oid]);
const setStatus = (db, oid, s) => db.query(`update public.orders set status = $2 where id = $1`, [oid, s]);
const meta = async (db, oid) => (await db.query(`select payment_meta m from public.orders where id = $1`, [oid])).rows[0].m;
const left = async (db) => (await db.query(`select coalesce(sum(remaining),0)::int s from public.robux_stock_lot_remaining()`)).rows[0].s;
const allocs = async (db, oid) => (await db.query(`select a.robux, a.modal_per100_idr::float p, a.modal_idr::float m, a.released_at is not null rel from public.robux_stock_allocations a join public.robux_stock_lots l on l.id = a.lot_id where order_id = $1 order by l.lot_date, l.created_at`, [oid])).rows;
const alerts = async (db) => (await db.query(`select order_code, robux_needed, robux_left from public.robux_stock_alerts order by created_at`)).rows;

test("Robux SQL: saklar adstore (default) → perilaku lama, tanpa alokasi", { skip }, async () => {
  const db = await freshDb();
  await db.exec(fs.readFileSync(MIG_RBX, "utf8")); // idempoten, config tetap satu baris
  assert.equal((await db.query(`select count(*)::int c, max(source) s from public.robux_stock_config`)).rows[0].s, "adstore");
  await db.exec(`insert into public.robux_stock_lots (lot_date, robux, modal_idr) values ('2026-12-21', 10000, 1200037)`);
  const o = await rbx(db, "1000 Robux");
  await pay(db, o);
  assert.equal((await meta(db, o)).fulfil_source, "adstore");
  assert.deepEqual(await allocs(db, o), []);
  assert.equal(await left(db), 10000);
  assert.deepEqual(await alerts(db), []);
  // game lain tidak pernah tersentuh
  const other = await order(db, { slug: "roblox-login", product: "1000 Robux", method: "qris_gopay", total: 5555 });
  await pay(db, other);
  assert.equal((await meta(db, other))?.fulfil_source, undefined);
});

test("Robux SQL: stok sendiri → tahan saat bayar, FIFO lintas lot, lepas saat batal/refund", { skip }, async () => {
  const db = await freshDb();
  await db.exec(`update public.robux_stock_config set source = 'own_stock'`);
  await db.exec(`insert into public.robux_stock_lots (lot_date, robux, modal_idr, note) values ('2026-12-01', 1000, 120000, 'lama'), ('2026-12-21', 10000, 1300000, 'baru')`);
  assert.equal(await left(db), 11000);
  const a = await rbx(db, "800 Robux");
  assert.equal(await left(db), 11000, "belum dibayar → belum ditahan");
  await pay(db, a);
  assert.deepEqual(await meta(db, a), { method: "qris_gopay", fulfil_source: "own_stock", robux: 800 });
  assert.deepEqual(await allocs(db, a), [{ robux: 800, p: 12000, m: 96000, rel: false }]);
  // 2 × 300 = 600 Robux: 200 sisa lot lama + 400 dari lot baru (FIFO)
  const b = await rbx(db, "300 Robux", { qty: 2 });
  await pay(db, b);
  assert.deepEqual(await allocs(db, b), [{ robux: 200, p: 12000, m: 24000, rel: false }, { robux: 400, p: 13000, m: 52000, rel: false }]);
  assert.equal(await left(db), 9600);
  // paid → fulfilling → done: tidak dialokasi ulang
  await setStatus(db, a, "fulfilling");
  await setStatus(db, a, "done");
  assert.equal((await allocs(db, a)).length, 1);
  // batal → stok kembali
  await setStatus(db, b, "cancelled");
  assert.equal(await left(db), 10200);
  assert.ok((await allocs(db, b)).every((r) => r.rel));
  // refund juga melepas
  const c = await rbx(db, "1.000 Robux");
  await pay(db, c);
  assert.equal(await left(db), 9200);
  await setStatus(db, c, "refunded");
  assert.equal(await left(db), 10200);
  // FAILED (belum terkirim) → stok kembali; refund setelahnya tidak mengubah apa pun
  const f = await rbx(db, "1.000 Robux");
  await pay(db, f);
  assert.equal(await left(db), 9200);
  await setStatus(db, f, "failed");
  assert.equal(await left(db), 10200);
  await setStatus(db, f, "refunded");
  assert.equal(await left(db), 10200);
  // refund setelah dikirim (done) → stok tetap kembali (keputusan owner 21/12, ralat)
  const d = await rbx(db, "1.000 Robux");
  await pay(db, d);
  await setStatus(db, d, "fulfilling");
  await setStatus(db, d, "done");
  assert.equal(await left(db), 9200);
  await setStatus(db, d, "refunded");
  assert.equal(await left(db), 10200);
  assert.deepEqual(await alerts(db), []);
});

test("Robux SQL: stok kurang → adstore + satu alert per order; stok tidak dipotong", { skip }, async () => {
  const db = await freshDb();
  await db.exec(`update public.robux_stock_config set source = 'own_stock'`);
  await db.exec(`insert into public.robux_stock_lots (robux, modal_idr) values (500, 60000)`);
  const o = await rbx(db, "1000 Robux", { code: "SKY-KURANG" });
  await pay(db, o);
  assert.equal((await meta(db, o)).fulfil_source, "adstore");
  assert.deepEqual(await allocs(db, o), []);
  assert.equal(await left(db), 500);
  assert.deepEqual(await alerts(db), [{ order_code: "SKY-KURANG", robux_needed: 1000, robux_left: 500 }]);
  // dibayar ulang setelah expired (konfirmasi telat) → tidak ada alert dobel
  await setStatus(db, o, "expired");
  await pay(db, o);
  assert.equal((await alerts(db)).length, 1);
  // nama produk tanpa angka → adstore tanpa alert
  const x = await rbx(db, "Robux custom");
  await pay(db, x);
  assert.equal((await meta(db, x)).fulfil_source, "adstore");
  assert.equal((await alerts(db)).length, 1);
});

test("Robux SQL: tabel stok hanya service_role; rollback bersih", { skip }, async () => {
  const db = await freshDb();
  for (const t of ["robux_stock_config", "robux_stock_lots", "robux_stock_allocations", "robux_stock_alerts"]) {
    const r = (await db.query(`select has_table_privilege('anon', 'public.${t}', 'select') a, has_table_privilege('authenticated', 'public.${t}', 'select') b, has_table_privilege('service_role', 'public.${t}', 'select') c, relrowsecurity rls from pg_class where oid = 'public.${t}'::regclass`)).rows[0];
    assert.deepEqual([r.a, r.b, r.c, r.rls], [false, false, true, true], t);
  }
  const f = (await db.query(`select has_function_privilege('anon','public.robux_stock_lot_remaining()','execute') a, has_function_privilege('authenticated','public.robux_stock_lot_remaining()','execute') b`)).rows[0];
  assert.deepEqual([f.a, f.b], [false, false]);
  await db.exec(fs.readFileSync(RB_RBX, "utf8"));
  const o = await rbx(db, "100 Robux");
  await pay(db, o);
  assert.equal((await meta(db, o)).fulfil_source, undefined);
});
