// Tes RPC & constraint migrasi Heart di Postgres lokal (PGlite, in-memory) — tidak
// menyentuh Supabase. Migrasi dibaca dari repo marketplace:
//   HEART_MIGRATION_DIR=/path/skyra-marketplace/supabase  node --test test/
// Dilewati bila PGlite (devDependency) atau file migrasi tidak ada.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121301_heart_core.sql");
const RB = path.join(DIR, "rollback/2026121301_heart_core_rollback.sql");

let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(MIG) ? "PGlite/migrasi tidak tersedia" : false;

const STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text);
create table public.orders (id uuid primary key, order_code text, game_slug text, created_at timestamptz default now(), status text);
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null, created_at timestamptz default now(), updated_at timestamptz default now());
`;
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function freshDb() {
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  return db;
}
const one = async (db, sql, params = []) => (await db.query(sql, params)).rows[0];

test("migrasi + RPC: klik ganda & atomik", { skip }, async (t) => {
  const db = await freshDb();
  const W = U(1), USER = U(2), ORD = U(3), ORD2 = U(4);
  await db.exec(`
    insert into auth.users values ('${USER}','john@example.com');
    insert into public.heart_workers (id, name, limit_instant, limit_reguler) values ('${W}','John',5,75);
    insert into public.orders (id, order_code, status) values ('${ORD}','HRT-1','fulfilling'), ('${ORD2}','HRT-2','fulfilling');
    insert into public.heart_orders (order_id, product_type, qty, worker_id, worker_rate_snap, queue_status, daily_limit)
      values ('${ORD}','reguler',150,'${W}',7000,'running',25), ('${ORD2}','instant',100,'${W}',14000,'running',null);
  `);

  await t.test("record_delivery: sekali per hari Sky (reguler), clamp ke sisa", async () => {
    const a = await one(db, `select public.heart_record_delivery($1,$2,25,7000,false,'2026-12-12',null,null) r`, [ORD, W]);
    assert.equal(a.r.ok, true);
    assert.equal(a.r.sent, 25);
    const b = await one(db, `select public.heart_record_delivery($1,$2,25,7000,false,'2026-12-12',null,null) r`, [ORD, W]);
    assert.deepEqual([b.r.ok, b.r.code], [false, "already_today"]);
    const c = await one(db, `select public.heart_record_delivery($1,$2,500,14000,false,'2026-12-12',null,null) r`, [ORD2, W]);
    assert.deepEqual([c.r.ok, c.r.amount, c.r.done], [true, 100, true]); // clamp 500 → 100
    const d = await one(db, `select public.heart_record_delivery($1,$2,10,14000,false,'2026-12-12',null,null) r`, [ORD2, W]);
    assert.equal(d.r.ok, false); // sudah done
    const wage = await one(db, `select wage_idr from public.heart_deliveries where order_id=$1`, [ORD2]);
    assert.equal(Number(wage.wage_idr), 14000);
  });

  await t.test("adjust: koreksi relatif ke sent, buka lagi order done", async () => {
    const id = (await one(db, `select id from public.heart_deliveries where order_id=$1`, [ORD2])).id;
    const r = (await one(db, `select public.heart_adjust_delivery($1,80,'Partial Received',null) r`, [id])).r;
    assert.deepEqual([r.ok, r.diff, r.sent, r.reopened], [true, 20, 80, true]);
    const r2 = (await one(db, `select public.heart_adjust_delivery($1,80,'x',null) r`, [id])).r;
    assert.equal(r2.ok, false); // aktual harus < efektif (80)
    const h = await one(db, `select sent, queue_status from public.heart_orders where order_id=$1`, [ORD2]);
    assert.deepEqual([h.sent, h.queue_status], [80, "running"]);
  });

  await t.test("data migrasi: legacy/bonus boleh >1 per hari, amount 0", async () => {
    await db.query(`insert into public.heart_deliveries (order_id, worker_id, product_type, sky_day, amount, status, source, wage_idr, legacy_row)
      values ($1,$2,'reguler','2026-12-12',25,'bonus','migrated',1750, 10), ($1,$2,'reguler','2026-12-12',25,'legacy','migrated',0, 11),
             ($1,$2,'reguler','2026-12-12',0,'sent','migrated',0, 12)`, [ORD, W]);
    await assert.rejects(db.query(`insert into public.heart_deliveries (order_id, worker_id, product_type, sky_day, amount, status) values ($1,$2,'reguler','2026-12-13',0,'sent')`, [ORD, W]));
    await assert.rejects(db.query(`insert into public.heart_deliveries (order_id, worker_id, product_type, sky_day, amount, status, source, legacy_row) values ($1,$2,'reguler','2026-12-13',5,'bonus','migrated',10)`, [ORD, W]));
  });

  await t.test("send all: klaim kuota atomik per hari Sky", async () => {
    await db.query(`insert into public.heart_sendall_claims (worker_id, kind, sky_day) values ($1,'reguler','2026-12-12')`, [W]);
    await assert.rejects(db.query(`insert into public.heart_sendall_claims (worker_id, kind, sky_day) values ($1,'reguler','2026-12-12')`, [W]), /duplicate key/);
    await db.query(`insert into public.heart_sendall_claims (worker_id, kind, sky_day) values ($1,'event','2026-12-12')`, [W]);
  });

  await t.test("mark_paid: klik ganda ditolak", async () => {
    const a = (await one(db, `select public.heart_mark_paid($1,'2026-12-01',19366,0,null) r`, [W])).r;
    assert.deepEqual([a.ok, Number(a.amount)], [true, 19366]);
    const b = (await one(db, `select public.heart_mark_paid($1,'2026-12-01',19366,0,null) r`, [W])).r; // data basi (paid_seen 0)
    assert.deepEqual([b.ok, b.code], [false, "stale"]);
    const c = (await one(db, `select public.heart_mark_paid($1,'2026-12-01',19366,19366,null) r`, [W])).r; // data segar
    assert.deepEqual([c.ok, c.code], [false, "already_paid"]);
    const n = await one(db, `select count(*)::int n from public.heart_payroll_adjustments where worker_id=$1 and kind='payment'`, [W]);
    assert.equal(n.n, 1);
  });

  await t.test("claim worker dari whitelist", async () => {
    await db.query(`insert into public.heart_worker_whitelist (email, worker_id) values ('john@example.com',$1)`, [W]);
    const r = (await one(db, `select public.heart_claim_worker($1) r`, [USER])).r;
    assert.equal(r.ok, true);
    assert.equal((await one(db, `select role from public.user_roles where user_id=$1`, [USER])).role, "worker");
    const x = (await one(db, `select public.heart_claim_worker($1) r`, [U(99)])).r;
    assert.equal(x.code, "no_user");
  });

  await t.test("resign_finalize: atomik + klik ganda", async () => {
    // masih aktif → harus resigning dulu
    let r = (await one(db, `select public.heart_resign_finalize($1,'[]'::jsonb,19366,null) r`, [W])).r;
    assert.equal(r.code, "bad_status");
    await db.query(`update public.heart_workers set status='resigning' where id=$1`, [W]);
    r = (await one(db, `select public.heart_resign_finalize($1,'[]'::jsonb,19366,null) r`, [W])).r;
    assert.equal(r.code, "active_orders"); // ORD & ORD2 masih running
    await db.query(`update public.heart_orders set queue_status='done' where worker_id=$1`, [W]);
    r = (await one(db, `select public.heart_resign_finalize($1,'[{"month":"2026-11-01","balance":5000}]'::jsonb,0,null) r`, [W])).r;
    assert.equal(r.code, "stale"); // paid_seen salah
    const bal = '[{"month":"2026-11-01","balance":5000},{"month":"2026-10-01","balance":-10}]';
    r = (await one(db, `select public.heart_resign_finalize($1,$2::jsonb,19366,null) r`, [W, bal])).r;
    assert.deepEqual([r.ok, Number(r.final_payment)], [true, 5000]);
    const r2 = (await one(db, `select public.heart_resign_finalize($1,$2::jsonb,24366,null) r`, [W, bal])).r;
    assert.deepEqual([r2.ok, r2.code], [false, "bad_status"]); // klik kedua
    const w = await one(db, `select status from public.heart_workers where id=$1`, [W]);
    assert.equal(w.status, "resigned");
    assert.equal((await one(db, `select count(*)::int n from public.user_roles where user_id=$1`, [USER])).n, 0);
    assert.equal((await one(db, `select count(*)::int n from public.heart_worker_whitelist where worker_id=$1`, [W])).n, 0);
    assert.equal((await one(db, `select count(*)::int n from public.heart_payroll_adjustments where note='Final resign settlement'`)).n, 1);
  });

  await t.test("orders tidak bisa dihapus bila punya delivery (RESTRICT)", async () => {
    await assert.rejects(db.query(`delete from public.orders where id=$1`, [ORD]), /foreign key/);
  });

  await t.test("RLS aktif di semua tabel heart_*", async () => {
    const r = await db.query(`select relname from pg_class where relname like 'heart_%' and relkind='r' and not relrowsecurity`);
    assert.deepEqual(r.rows, []);
  });

  await t.test("rollback bersih", { skip: !fs.existsSync(RB) }, async () => {
    await db.exec(fs.readFileSync(RB, "utf8"));
    const r = await db.query(`select relname from pg_class where relname like 'heart_%'`);
    assert.deepEqual(r.rows, []);
    const f = await db.query(`select proname from pg_proc where proname like 'heart_%'`);
    assert.deepEqual(f.rows, []);
    // migrasi bisa dijalankan ulang setelah rollback
    await db.exec(fs.readFileSync(MIG, "utf8"));
  });
});
