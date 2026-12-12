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

test("aksi QC terdaftar + parseOrderIds", async () => {
  const A = await import("../src/heart/actions.js");
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_bulk_received, "function");
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_worker_delete, "function");
  const id = U(5);
  assert.deepEqual(A.parseOrderIds(`${id}, ${id.toUpperCase()} bukan-uuid`), [id]);
  assert.deepEqual(A.parseOrderIds(""), []);
});

test("logHeartError tidak pernah melempar", async () => {
  const A = await import("../src/heart/actions.js");
  await assert.doesNotReject(() => A.logHeartError("cron", "router", null, new Error("token=abc gagal")));
});
