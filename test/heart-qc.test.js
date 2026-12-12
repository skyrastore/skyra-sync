// Perbaikan QC Tahap A: hapus worker permanen (RPC), error log, bulk received.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
process.env.APPS_SCRIPT_URL ||= "http://localhost:1/never";
process.env.APPS_SCRIPT_SECRET ||= "test";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121301_heart_core.sql");
const MIG3 = path.join(DIR, "migrations/2026121303_heart_qc_fixes.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(MIG3) ? "PGlite/migrasi tidak tersedia" : false;
const STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text);
create table public.orders (id uuid primary key, order_code text, game_slug text, created_at timestamptz default now(), status text);
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null, created_at timestamptz default now(), updated_at timestamptz default now());
`;
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];

test("heart_worker_delete: hanya worker nonaktif tanpa riwayat", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  await db.exec(fs.readFileSync(MIG3, "utf8"));
  const A = U(1), B = U(2), C = U(3), USER = U(9), ORD = U(10);
  await db.exec(`
    insert into auth.users values ('${USER}','x@example.com');
    insert into public.user_roles values ('${USER}','worker');
    insert into public.heart_workers (id, name, status, user_id) values ('${A}','Aktif','active',null), ('${B}','Salah','disabled','${USER}'), ('${C}','Lama','resigned',null);
    insert into public.heart_worker_whitelist (email, worker_id) values ('x@example.com','${B}');
    insert into public.orders (id, order_code, status) values ('${ORD}','HRT-9','done');
    insert into public.heart_orders (order_id, product_type, qty, sent, worker_id, queue_status) values ('${ORD}','instant',100,100,'${C}','done');
  `);
  assert.equal((await one(db, `select public.heart_worker_delete($1,null) r`, [A])).r.code, "still_active");
  assert.equal((await one(db, `select public.heart_worker_delete($1,null) r`, [C])).r.code, "has_history");
  assert.equal((await one(db, `select public.heart_worker_delete($1,null) r`, [B])).r.ok, true);
  assert.equal((await one(db, `select count(*)::int n from public.heart_workers where id=$1`, [B])).n, 0);
  assert.equal((await one(db, `select count(*)::int n from public.heart_worker_whitelist`)).n, 0);
  assert.equal((await one(db, `select count(*)::int n from public.user_roles where role='worker'`)).n, 0);
  assert.equal((await one(db, `select public.heart_worker_delete($1,null) r`, [B])).r.code, "not_found"); // klik kedua
  await db.exec(`insert into public.heart_error_logs (source, message) values ('cron','x')`);
  assert.equal((await one(db, `select count(*)::int n from public.heart_error_logs`)).n, 1);
});

test("heart_set_received: over-log, backfill, over_qty, worker salah, dry run", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  await db.exec(fs.readFileSync(MIG3, "utf8"));
  const W = U(1), W2 = U(2), O1 = U(11), O2 = U(12), O3 = U(13);
  await db.exec(`
    insert into public.heart_workers (id, name) values ('${W}','John'), ('${W2}','Sasa');
    insert into public.orders (id, order_code, status) values ('${O1}','HRT-1','done'), ('${O2}','HRT-2','fulfilling'), ('${O3}','HRT-3','fulfilling');
    insert into public.heart_orders (order_id, product_type, qty, worker_id, worker_rate_snap, queue_status, daily_limit)
      values ('${O1}','instant',100,'${W}',14000,'running',null), ('${O2}','reguler',150,'${W}',7000,'running',25), ('${O3}','instant',100,'${W2}',14000,'running',null);
  `);
  const rec = (o, w, n) => one(db, `select public.heart_record_delivery($1,$2,$3,${"$"}4,false,'2026-12-12',null,null) r`, [o, w, n, 14000]);
  await rec(O1, W, 60); await rec(O1, W, 40); // tercatat 100, done
  const set = async (o, w, n, dry = false, rate = 14000) => (await one(db, `select public.heart_set_received($1,$2,$3,$4,false,'2026-12-13',null,$5) r`, [o, w, n, rate, dry])).r;
  // dry run tidak menulis
  const pv = await set(O1, W, 70, true);
  assert.deepEqual([pv.ok, pv.diff, pv.new_status], [true, -30, "running"]);
  assert.equal((await one(db, `select sent from public.heart_orders where order_id=$1`, [O1])).sent, 100);
  // over-log 100 → 70: adjust −30 pada kiriman terbaru (40), upah −4200, kembali running
  const a = await set(O1, W, 70);
  assert.deepEqual([a.ok, a.diff, a.new_status, a.unlogged], [true, -30, "running", 0]);
  const adj = await one(db, `select amount, reason, wage_idr::numeric w from public.heart_deliveries where order_id=$1 and status='adjust'`, [O1]);
  assert.deepEqual([adj.amount, adj.reason, Number(adj.w)], [-30, "Adjustment - Over-log (customer report)", -4200]);
  // over-log lebih besar dari satu baris: 70 → 5 menyebar ke dua kiriman
  const b = await set(O1, W, 5);
  assert.equal(b.diff, -65);
  assert.equal((await one(db, `select coalesce(sum(amount),0)::int s from public.heart_deliveries where order_id=$1`, [O1])).s, 5);
  // backfill 5 → 100: kiriman +95 atas nama worker, done
  const c = await set(O1, W, 100);
  assert.deepEqual([c.diff, c.new_status], [95, "done"]);
  const bf = await one(db, `select amount, reason, worker_id from public.heart_deliveries where order_id=$1 and reason like 'Backfill%'`, [O1]);
  assert.deepEqual([bf.amount, bf.reason, bf.worker_id], [95, "Backfill - Admin recorded missing delivery", W]);
  // over qty dilewati, worker salah ditolak, sama → no_change
  assert.equal((await set(O1, W, 101)).code, "over_qty");
  assert.equal((await set(O3, W, 50)).code, "not_yours");
  assert.equal((await set(O1, W, 100)).code, "no_change");
  // reguler: backfill di hari Sky yang sama dengan kiriman harian tetap boleh
  await one(db, `select public.heart_record_delivery($1,$2,25,7000,false,'2026-12-13',null,null) r`, [O2, W]);
  const d = await set(O2, W, 50, false, 7000);
  assert.deepEqual([d.ok, d.diff, d.new_status], [true, 25, "running"]);
});

test("aksi QC terdaftar + parseReceivedItems", async () => {
  const A = await import("../src/heart/actions.js");
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_bulk_set_received, "function");
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_worker_delete, "function");
  assert.equal(A.HEART_ADMIN_ACTIONS.heart_bulk_received, undefined);
  const r = A.parseReceivedItems("SKY-ABC123 100\nREC0042: 25\n#HRT-9=0\n\nrusak");
  assert.deepEqual(r.items, [{ ref: "SKY-ABC123", received: 100 }, { ref: "REC0042", received: 25 }, { ref: "HRT-9", received: 0 }]);
  assert.equal(r.errors.length, 1);
  assert.equal(A.parseReceivedItems("A1B 5\na1b 6").errors.length, 1); // dobel
});

test("logHeartError tidak pernah melempar", async () => {
  const A = await import("../src/heart/actions.js");
  await assert.doesNotReject(() => A.logHeartError("cron", "router", null, new Error("token=abc gagal")));
});
