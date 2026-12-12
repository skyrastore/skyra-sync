// Perbaikan QC Tahap C (12/12): ADDENDUM #11 tanpa refund parsial, kunci verifikasi
// per order di DB, throttle email daftar order, penautan order Heart via email terverifikasi.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const L = await import("../src/heart/logic.js");
const A = await import("../src/heart/actions.js");

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIGS = ["2026121301_heart_core.sql", "2026121303_heart_qc_fixes.sql", "2026121304_heart_tahap_b_fixes.sql", "2026121305_heart_tahap_c_fixes.sql"].map((f) => path.join(DIR, "migrations", f));
const RB5 = path.join(DIR, "rollback/2026121305_heart_tahap_c_fixes_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !MIGS.every((f) => fs.existsSync(f)) ? "PGlite/migrasi tidak tersedia" : false;
const STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, raw_app_meta_data jsonb);
create table public.orders (id uuid primary key, order_code text, game_slug text, created_at timestamptz default now(), status text, email text, user_id uuid);
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null, created_at timestamptz default now(), updated_at timestamptz default now());
`;
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];
const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");

test("ADDENDUM #11: aksi refund parsial tidak ada lagi di admin", () => {
  assert.equal(A.HEART_ADMIN_ACTIONS.heart_refund_partial, undefined);
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_refund_full, "function");
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_cancel, "function");
  assert.doesNotMatch(src, /refundPartial|partialRefund|refundMoney/);
});

test("ADDENDUM #11: refund penuh & cancel+refund dikunci worker null + sent 0 di update DB", () => {
  const full = src.slice(src.indexOf("async function refundFull"), src.indexOf("async function refundFull") + 1400);
  assert.match(full, /L\.canFullRefund\(h\)/);
  assert.match(full, /\.eq\("sent", 0\)\s*\.is\("worker_id", null\)/);
  const cancel = src.slice(src.indexOf("async function cancelOrder"), src.indexOf("async function cancelOrder") + 2600);
  assert.match(cancel, /L\.canFullRefund\(h\)/);
  assert.match(cancel, /\.eq\("sent", 0\)\s*\.is\("worker_id", null\)/);
});

test("guard: order dengan worker / sudah terkirim ditolak sebelum menyentuh dana", () => {
  for (const h of [
    { product_type: "reguler", worker_id: "w", sent: 0, bot_added: false, queue_status: "running" },
    { product_type: "instant", worker_id: null, sent: 10, queue_status: "waiting" },
  ]) {
    const g = L.canFullRefund(h);
    assert.equal(g.ok, false);
    assert.doesNotMatch(g.reason, /parsial —|pakai refund parsial/);
  }
});

test("migrasi 2026121305: kunci verifikasi 10 gagal/1 jam global, reset saat sukses", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  for (const f of MIGS) await db.exec(fs.readFileSync(f, "utf8"));
  await db.query(`insert into public.orders (id, order_code, game_slug, status) values ($1,'H1','heart-sky-service','paid')`, [U(1)]);
  await db.query(`insert into public.heart_orders (order_id, product_type, qty) values ($1,'instant',100)`, [U(1)]);
  const res = async (ok) => (await one(db, "select public.heart_verify_result($1,$2,10,60) as t", [U(1), ok])).t;
  for (let i = 0; i < 5; i++) assert.equal(await res(false), null);
  assert.equal(await res(true), null); // sukses → reset
  assert.equal((await one(db, "select verify_fail from public.heart_orders where order_id=$1", [U(1)])).verify_fail, 0);
  for (let i = 0; i < 9; i++) assert.equal(await res(false), null);
  const until = await res(false); // gagal ke-10 → kunci
  assert.ok(until);
  assert.ok((await one(db, "select public.heart_verify_locked($1) as t", [U(1)])).t);
  // Saat terkunci, kontak benar pun tidak membuka & tidak mereset.
  assert.ok(await res(true));
  assert.equal((await one(db, "select verify_fail from public.heart_orders where order_id=$1", [U(1)])).verify_fail, 10);
  // Kunci lewat → hitungan mulai lagi dari 1.
  await db.query("update public.heart_orders set verify_locked_until = now() - interval '1 minute' where order_id=$1", [U(1)]);
  assert.equal((await one(db, "select public.heart_verify_locked($1) as t", [U(1)])).t, null);
  assert.equal(await res(false), null);
  assert.equal((await one(db, "select verify_fail from public.heart_orders where order_id=$1", [U(1)])).verify_fail, 1);
  // Hanya service_role.
  const g = await one(db, "select has_function_privilege('anon','public.heart_verify_result(uuid,boolean,integer,integer)','execute') a, has_function_privilege('service_role','public.heart_verify_result(uuid,boolean,integer,integer)','execute') s");
  assert.deepEqual([g.a, g.s], [false, true]);
  await db.exec(fs.readFileSync(RB5, "utf8"));
  const col = await one(db, "select count(*)::int n from information_schema.columns where table_name='heart_orders' and column_name like 'verify_%'");
  assert.equal(col.n, 0);
});

test("migrasi 2026121305: tanpa throttle email; tautan order hanya akun Google terverifikasi", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  for (const f of MIGS) await db.exec(fs.readFileSync(f, "utf8"));
  assert.equal((await one(db, "select to_regclass('public.heart_email_throttle') as t")).t, null);
  assert.equal((await one(db, "select count(*)::int n from pg_proc where proname='heart_email_throttle_take'")).n, 0);

  await db.query(`insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values
    ($1,'Buyer@Mail.com',now(),'{"provider":"google","providers":["google"]}'),
    ($2,'other@mail.com',null,'{"provider":"google"}'),
    ($3,'buyer@mail.com',now(),'{"provider":"email","providers":["email"]}')`, [U(10), U(11), U(13)]);
  await db.query(`insert into public.orders (id, order_code, game_slug, status, email, user_id) values
    ($1,'A','heart-sky-service','done',' buyer@mail.com',null),
    ($2,'B','heart-sky-service','done','BUYER@MAIL.COM',null),
    ($3,'C','mlbb','done','buyer@mail.com',null),
    ($4,'D','heart-sky-service','done','buyer@mail.com',$5),
    ($6,'E','heart-sky-service','done','other@mail.com',null)`, [U(1), U(2), U(3), U(4), U(12), U(5)]);
  // Email terverifikasi tapi bukan Google → tidak menautkan.
  assert.equal((await one(db, "select public.heart_link_orders($1) as n", [U(13)])).n, 0);
  assert.equal((await one(db, "select public.heart_link_orders($1) as n", [U(10)])).n, 2);
  assert.equal((await one(db, "select public.heart_link_orders($1) as n", [U(10)])).n, 0); // idempoten
  const rows = (await db.query("select order_code, user_id from public.orders order by order_code")).rows;
  assert.deepEqual(rows.map((r) => [r.order_code, r.user_id]), [["A", U(10)], ["B", U(10)], ["C", null], ["D", U(12)], ["E", null]]);
  // Email belum terverifikasi → tidak menautkan apa pun.
  assert.equal((await one(db, "select public.heart_link_orders($1) as n", [U(11)])).n, 0);
});
