// Perbaikan tahap 2 (14/12/2026) — Heart: kirim idempoten, klaim lintas layanan, batas koreksi
// worker, catatan, split basi, Send All 0 order, email pembeli, resigning baca, mode bayangan,
// pembatalan penyesuaian payroll. DB nyata = PGlite + migrasi Heart + 2026121402 (data SINTETIS).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121402_heart_tahap2_guards.sql");
const RB = path.join(DIR, "rollback/2026121402_heart_tahap2_guards_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const missing = !PGlite ? "PGlite tidak terpasang (npm ci)" : !fs.existsSync(MIG) ? `migrasi 2026121402 tidak ada di ${DIR}` : null;
if (missing) test("tes tahap 2 Heart butuh PGlite + migrasi", () => assert.fail(missing));
const skip = missing || false;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];

// ── DB + klien supabase palsu di atas PGlite (dipasang SEBELUM modul Heart dimuat) ──
let db = null;
let client = null;
if (!skip) {
  const S = await import("../scripts/heart-migrate.mjs");
  db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  // Tabel Joki minimal (cek silang satu akun = satu layanan).
  await db.exec(`
    create table if not exists public.jsky_workers (id uuid primary key, name text, user_id uuid, status text default 'active');
    create table if not exists public.jsky_worker_whitelist (email text primary key, worker_id uuid);
  `);
  const { pgSupabase } = await import("./helpers/pg-supabase.js");
  client = pgSupabase(db);
}
const proxy = { from: (...a) => client.from(...a), rpc: (...a) => client.rpc(...a) };
mock.module("../src/supabase.js", { namedExports: { supabase: proxy } });
const A = await import("../src/heart/actions.js");
const L = await import("../src/heart/logic.js");
const API = await import("../src/heart/api.js");

const W1 = U(101), W2 = U(102), USER1 = U(201), USER2 = U(202);
let seq = 0;
async function newOrder({ type = "instant", qty = 100, sent = 0, worker = W1, status = "running", name = "Ana", contact = "81234", email = "buyer@example.com", daily = null, bot = false } = {}) {
  const id = U(1000 + ++seq);
  await db.query(
    `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, status, phone, email)
     values ($1, $2, 'heart-sky-service', 'Heart', 'Heart', 10000, 10000, 10000, 'fulfilling', '081234', $3)`,
    [id, `HRT-${seq}`, email],
  );
  await db.query(
    `insert into public.heart_orders (order_id, product_type, qty, sent, worker_id, worker_rate_snap, queue_status, customer_name, contact, daily_limit, bot_added, assigned_at)
     values ($1,$2,$3,$4,$5,10000,$6,$7,$8,$9,$10, now())`,
    [id, type, qty, sent, worker, status, name, contact, daily, bot],
  );
  return id;
}
const worker = async (id) => (await db.query("select * from public.heart_workers where id=$1", [id])).rows[0];
const actor = { user_id: USER1, label: "worker:Budi" };

if (!skip) {
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values
      ('${USER1}','budi@example.com', now(), '{"provider":"google"}'), ('${USER2}','sari@example.com', now(), '{"provider":"google"}');
    insert into public.user_roles (user_id, role) values ('${USER1}','worker');
    insert into public.heart_workers (id, name, user_id, status, work_status, open_instant, open_special, open_reguler, open_event)
      values ('${W1}','Budi','${USER1}','active','running', true, true, true, true),
             ('${W2}','Sari',null,'active','running', true, true, true, true);
  `);
}

// ═══ #1 send_hearts idempoten ═══════════════════════════════
test("#1 RPC: client_req_id sama → duplicate, expected_sent beda → stale_sent, panggilan lama 9 argumen tetap jalan", { skip }, async () => {
  const o = await newOrder({ qty: 100 });
  const call = (args) => one(db, `select public.heart_record_delivery(${args}) r`);
  const req = U(9001);
  const a = (await call(`'${o}','${W1}',30,10000,false,'2026-12-14',null,null,null,0,'${req}'`)).r;
  assert.deepEqual([a.ok, a.sent], [true, 30]);
  const b = (await call(`'${o}','${W1}',30,10000,false,'2026-12-14',null,null,null,0,'${req}'`)).r;
  assert.deepEqual([b.ok, b.code, b.sent], [false, "duplicate", 30]); // tab kedua / ulang setelah timeout
  const c = (await call(`'${o}','${W1}',30,10000,false,'2026-12-14',null,null,null,0,'${U(9002)}'`)).r;
  assert.deepEqual([c.ok, c.code, c.sent], [false, "stale_sent", 30]); // worker melihat sent=0, padahal sudah 30
  const d = (await call(`'${o}','${W1}',10,10000,false,'2026-12-14',null,null`)).r; // VPS lama
  assert.deepEqual([d.ok, d.sent], [true, 40]);
  const n = await one(db, "select count(*)::int n, sum(amount)::int s from public.heart_deliveries where order_id=$1", [o]);
  assert.deepEqual([n.n, n.s], [2, 40]);
  await assert.rejects(db.query(`insert into public.heart_deliveries (order_id, worker_id, product_type, sky_day, amount, client_req_id) values ($1,$2,'instant','2026-12-14',1,$3)`, [o, W1, req]));
});

test("#1 send_hearts: dua tab dengan id sama → satu kiriman; angka basi → ditolak ramah", { skip }, async () => {
  const o = await newOrder({ qty: 100 });
  const w = await worker(W1);
  const req = U(9101);
  const [r1, r2] = await Promise.all([
    A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, expected_sent: 0, client_req_id: req }, actor),
    A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, expected_sent: 0, client_req_id: req }, actor),
  ]);
  assert.equal(r1.ok && r2.ok, true);
  assert.equal([r1, r2].filter((r) => /Sudah tercatat sebelumnya/.test(r.message)).length, 1);
  assert.equal((await one(db, "select sent from public.heart_orders where order_id=$1", [o])).sent, 50);
  // Tab lain masih menampilkan sent=0 dengan id baru → ditolak, tidak menambah 50 lagi.
  const r3 = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, expected_sent: 0, client_req_id: U(9102) }, actor);
  assert.equal(r3.ok, false);
  assert.match(r3.message, /Jumlah sudah berubah \(sekarang 50\/100\).*muat ulang/);
  assert.equal((await one(db, "select sent from public.heart_orders where order_id=$1", [o])).sent, 50);
  const bad = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 5, expected_sent: 50, client_req_id: "bukan-uuid" }, actor);
  assert.equal(bad.status, 400);
});

test("#1 send_hearts: filter testing mode sama dengan kirim harian", { skip }, async () => {
  const admin = { user_id: U(300), label: "admin" };
  await A.HEART_ADMIN_ACTIONS.heart_setting_set({ key: "testing_mode", value: "true" }, admin);
  try {
    const w = await worker(W1);
    const real = await newOrder({ name: "Ana" });
    const r = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: real, amount: 10, expected_sent: 0 }, actor);
    assert.deepEqual([r.ok, r.message], [false, "Mode testing: hanya order test."]);
    const t = await newOrder({ name: "Test Ana" });
    assert.equal((await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: t, amount: 10, expected_sent: 0 }, actor)).ok, true);
  } finally {
    await A.HEART_ADMIN_ACTIONS.heart_setting_set({ key: "testing_mode", value: "false" }, admin);
  }
});

test("#1 migrasi belum di-apply → kirim tetap jalan tanpa pengaman (deteksi PGRST202)", () => {
  assert.equal(A.isMissingRpcSignature({ code: "PGRST202", message: "x" }), true);
  assert.equal(A.isMissingRpcSignature({ message: "Could not find the function public.heart_record_delivery(p_client_req, ...)" }), true);
  assert.equal(A.isMissingRpcSignature({ code: "P0001", message: "boom" }), false);
});

test("#1 rollback 2026121402 bersih & migrasi bisa di-apply ulang", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const d2 = await S.pgliteDb(DIR);
  await d2.exec(fs.readFileSync(MIG, "utf8"));
  await d2.exec(fs.readFileSync(RB, "utf8"));
  const cols = await d2.query(`select 1 from information_schema.columns where table_name='heart_deliveries' and column_name='client_req_id'`);
  assert.equal(cols.rows.length, 0);
  const fns = await d2.query(`select pg_get_function_identity_arguments(p.oid) a from pg_proc p where proname='heart_record_delivery'`);
  assert.equal(fns.rows.length, 1);
  assert.doesNotMatch(fns.rows[0].a, /p_client_req/);
  await d2.exec(fs.readFileSync(MIG, "utf8"));
  await d2.exec(fs.readFileSync(MIG, "utf8")); // idempoten
});

// ═══ #2 satu akun = satu layanan ═══════════════════════════
test("#2 heart_claim_worker menolak akun yang sudah worker Joki; whitelist Heart cek email Joki", { skip }, async () => {
  const JW = U(501), USER3 = U(203), W3 = U(103);
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ('${USER3}','dua@example.com', now(), '{"provider":"google"}');
    insert into public.jsky_workers (id, name, user_id) values ('${JW}','Joko','${USER3}');
    insert into public.heart_workers (id, name, status) values ('${W3}','Dua','active');
    insert into public.heart_worker_whitelist (email, worker_id) values ('dua@example.com','${W3}');
  `);
  const r = (await one(db, "select public.heart_claim_worker($1) r", [USER3])).r;
  assert.deepEqual([r.ok, r.code], [false, "other_service"]);
  assert.equal((await one(db, "select user_id from public.heart_workers where id=$1", [W3])).user_id, null);

  await db.query("insert into public.jsky_worker_whitelist (email, worker_id) values ('joki@example.com', $1)", [JW]);
  const admin = { user_id: U(300), label: "admin" };
  const s = await A.HEART_ADMIN_ACTIONS.heart_whitelist_set({ worker_id: W2, email: "joki@example.com" }, admin);
  assert.equal(s.ok, false);
  assert.match(s.message, /worker Joki/);
  const c = await A.HEART_ADMIN_ACTIONS.heart_worker_create({ name: "Baru", email: "JOKI@example.com" }, admin);
  assert.equal(c.ok, false);
  assert.match(c.message, /worker Joki/);
  const okSet = await A.HEART_ADMIN_ACTIONS.heart_whitelist_set({ worker_id: W2, email: "sari@example.com" }, admin);
  assert.equal(okSet.ok, true);
});

// ═══ #3 koreksi kiriman oleh worker ═════════════════════════
test("#3 adjust_delivery worker: ≤7 hari, order masih dipegang & belum selesai; admin tetap bisa", { skip }, async () => {
  const w = await worker(W1);
  const o = await newOrder({ qty: 100 });
  const r = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 40, expected_sent: 0 }, actor);
  const id = r.data.delivery_id;
  // baru → boleh
  const ok1 = await A.HEART_WORKER_ACTIONS.adjust_delivery(w, { delivery_id: id, actual: 35 }, actor);
  assert.equal(ok1.ok, true);
  // > 7 hari → minta admin
  await db.query("update public.heart_deliveries set delivered_at = now() - interval '8 days' where id=$1", [id]);
  const old = await A.HEART_WORKER_ACTIONS.adjust_delivery(w, { delivery_id: id, actual: 30 }, actor);
  assert.equal(old.ok, false);
  assert.match(old.message, /lebih dari 7 hari — minta admin/);
  await db.query("update public.heart_deliveries set delivered_at = now() where id=$1", [id]);
  // order dipindah ke worker lain → minta admin
  await db.query("update public.heart_orders set worker_id=$2 where order_id=$1", [o, W2]);
  const moved = await A.HEART_WORKER_ACTIONS.adjust_delivery(w, { delivery_id: id, actual: 30 }, actor);
  assert.match(moved.message, /tidak kamu pegang — minta admin/);
  // order dibatalkan → minta admin (order selesai TETAP boleh dikoreksi worker, lihat pure guard)
  await db.query("update public.heart_orders set worker_id=$2, queue_status='cancelled' where order_id=$1", [o, W1]);
  const canc = await A.HEART_WORKER_ACTIONS.adjust_delivery(w, { delivery_id: id, actual: 30 }, actor);
  assert.match(canc.message, /dibatalkan — minta admin/);
  await db.query("update public.heart_orders set queue_status='done' where order_id=$1", [o]);
  // admin tanpa batas tsb.
  const adm = await A.HEART_ADMIN_ACTIONS.heart_adjust_delivery({ delivery_id: id, actual: 30 }, { user_id: U(300), label: "admin" });
  assert.equal(adm.ok, true);
  // pure guard
  const now = new Date("2026-12-14T00:00:00Z");
  assert.equal(A.workerAdjustGuard({ worker_id: W1, delivered_at: "2026-12-07T01:00:00Z" }, { worker_id: W1, queue_status: "running" }, { id: W1 }, now).ok, true);
  assert.equal(A.workerAdjustGuard({ worker_id: W1, delivered_at: "2026-12-06T23:00:00Z" }, { worker_id: W1, queue_status: "running" }, { id: W1 }, now).ok, false);
  assert.equal(A.workerAdjustGuard({ worker_id: W1, delivered_at: "2026-12-10T01:00:00Z" }, { worker_id: W1, queue_status: "done" }, { id: W1 }, now).ok, true);
  assert.equal(A.workerAdjustGuard({ worker_id: W1, delivered_at: "2026-12-10T01:00:00Z" }, { worker_id: W1, queue_status: "cancelled" }, { id: W1 }, now).ok, false);
});

// ═══ #4 catatan worker ══════════════════════════════════════
test("#4 catatan worker hanya untuk order aktif", { skip }, async () => {
  const w = await worker(W1);
  const o = await newOrder({});
  assert.equal((await A.HEART_WORKER_ACTIONS.set_note(w, { order_id: o, note: "on the way" }, actor)).ok, true);
  for (const st of ["done", "cancelled"]) {
    await db.query("update public.heart_orders set queue_status=$2 where order_id=$1", [o, st]);
    const r = await A.HEART_WORKER_ACTIONS.set_note(w, { order_id: o, note: "ubah" }, actor);
    assert.equal(r.ok, false, st);
    assert.equal((await one(db, "select worker_note from public.heart_orders where order_id=$1", [o])).worker_note, "on the way");
  }
});

// ═══ #5 split/reassign data basi ═════════════════════════════
test("#5 reassign/split: update dijaga .eq('sent', h.sent)", () => {
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function reassign("), src.indexOf("// refund_do umum"));
  assert.match(fn, /\.update\(patch\)\.eq\("order_id", h\.order_id\)\.eq\("queue_status", h\.queue_status\)\.eq\("sent", h\.sent\)/);
  assert.match(fn, /Order berubah, muat ulang/);
});

test("#5 reassign: kiriman masuk setelah baca → split ditolak (simulasi baca basi)", { skip }, async () => {
  const o = await newOrder({ qty: 100, sent: 20 });
  // Simulasi: kiriman masuk antara loadHeart dan update. Bungkus rpc/from: setelah baca
  // heart_orders pertama, sent diubah di DB.
  let armed = true;
  const realFrom = client.from;
  client.from = (t) => {
    const q = realFrom(t);
    if (t === "heart_orders" && armed) {
      const orig = q.maybeSingle;
      q.maybeSingle = async () => {
        const r = await orig();
        if (armed && r.data?.order_id === o) {
          armed = false;
          await db.query("update public.heart_orders set sent = 30 where order_id=$1", [o]);
        }
        return r;
      };
    }
    return q;
  };
  try {
    const r = await A.HEART_ADMIN_ACTIONS.heart_reassign({ order_id: o, worker_id: W2 }, { user_id: U(300), label: "admin" });
    assert.equal(r.ok, false);
    assert.match(r.message, /muat ulang/);
    assert.equal((await one(db, "select worker_id from public.heart_orders where order_id=$1", [o])).worker_id, W1);
  } finally {
    client.from = realFrom;
  }
});

// ═══ #6 Send All 0 order → klaim dilepas ═════════════════════
test("#6 Kirim semua tanpa hasil melepas kuota harian; dengan hasil tetap terkunci", { skip }, async () => {
  const w = await worker(W1);
  const r0 = await A.HEART_WORKER_ACTIONS.send_all(w, { kind: "event" }, actor);
  assert.equal(r0.ok, true);
  assert.match(r0.message, /tidak ada order yang terkirim/);
  assert.equal((await one(db, "select count(*)::int n from public.heart_sendall_claims where worker_id=$1 and kind='event'", [W1])).n, 0);
  await newOrder({ type: "event", qty: 100, daily: 25, bot: true, name: "Evi" });
  const r1 = await A.HEART_WORKER_ACTIONS.send_all(w, { kind: "event" }, actor);
  assert.match(r1.message, /1 order, 25 heart/);
  assert.equal((await one(db, "select count(*)::int n from public.heart_sendall_claims where worker_id=$1 and kind='event'", [W1])).n, 1);
  const r2 = await A.HEART_WORKER_ACTIONS.send_all(w, { kind: "event" }, actor);
  assert.match(r2.message, /sudah dipakai hari Sky ini/);
});

// ═══ #7 email pembeli tidak ke worker ═══════════════════════
test("#7 antrean & detail worker tanpa email pembeli (WA tetap ada)", { skip }, async () => {
  const w = await worker(W1);
  const o = await newOrder({ contact: "81299" });
  const d = await A.HEART_WORKER_ACTIONS.order_detail(w, { order_id: o }, actor);
  assert.equal("email" in d.data.order, false);
  assert.equal(d.data.order.contact, "81299");
  const q = await A.HEART_WORKER_ACTIONS.my_queue(w, {}, actor);
  assert.doesNotMatch(JSON.stringify(q.data), /buyer@example\.com/);
  // kontak berupa email → diganti nomor WA order, bukan email
  assert.equal(L.workerContact({ contact: "a@b.co" }, { phone: "0812" }), "0812");
  assert.equal(L.workerContact({ contact: "a@b.co" }, {}), null);
  assert.equal(L.workerContact({ contact: "@ig_handle" }, {}), "@ig_handle");
});

// ═══ #8 resigning: baca boleh, tulis tidak ═══════════════════
test("#8 worker resigning: aksi baca lolos, aksi tulis ditolak", { skip }, async () => {
  await db.query("update public.heart_workers set status='resigning' where id=$1", [W1]);
  try {
    const rd = await A.resolveWorker(USER1, { readOnly: true });
    assert.equal(rd.worker?.status, "resigning");
    const wr = await A.resolveWorker(USER1);
    assert.equal(wr.error.status, 403);
    assert.match(wr.error.message, /resigning/);
    // Lapis kedua: aksi tulis tetap menolak walau dipanggil langsung.
    const w = await worker(W1);
    const o = await newOrder({});
    assert.equal((await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 1 }, actor)).status, 403);
    assert.equal((await A.HEART_WORKER_ACTIONS.adjust_delivery(w, { delivery_id: 1, actual: 0 }, actor)).status, 403);
    assert.equal((await A.HEART_WORKER_ACTIONS.set_note(w, { order_id: o, note: "x" }, actor)).status, 403);
    assert.equal((await A.HEART_WORKER_ACTIONS.my_payroll(w, {}, actor)).ok, true);
  } finally {
    await db.query("update public.heart_workers set status='active' where id=$1", [W1]);
  }
  const src = fs.readFileSync(new URL("../src/heart/api.js", import.meta.url), "utf8");
  assert.match(src, /resolveWorker\(userId, \{ readOnly: HEART_WORKER_READ_ACTIONS\.has\(action\) \}\)/);
  assert.equal(API.shadowRefusesWorker("send_hearts", A.HEART_WORKER_READ_ACTIONS, false), false);
});

// ═══ #9 mode bayangan: worker tanpa error mentah ═════════════
test("#9 worker 'me': shadow hanya on + last_ok_at", { skip }, async () => {
  assert.deepEqual(A.workerShadowView({ on: true, last_sync_at: "a", last_ok_at: "b", last_error: "relation x does not exist" }), { on: true, last_ok_at: "b" });
  assert.deepEqual(A.workerShadowView({ on: false }), { on: false });
  const old = { e: process.env.HEART_ENABLED, s: process.env.HEART_SHADOW };
  process.env.HEART_ENABLED = "true";
  process.env.HEART_SHADOW = "true";
  try {
    await db.query("insert into public.heart_settings (key, value) values ('shadow_last_error','PGRST secret detail'), ('shadow_last_ok_at','2026-12-14T00:00:00Z') on conflict (key) do update set value=excluded.value");
    const me = await A.HEART_WORKER_ACTIONS.me(await worker(W1), {}, actor);
    assert.deepEqual(me.data.shadow, { on: true, last_ok_at: "2026-12-14T00:00:00Z" });
    assert.doesNotMatch(JSON.stringify(me.data), /PGRST secret/);
    // admin tetap melihat error lengkap
    const st = await A.HEART_ADMIN_ACTIONS.heart_shadow_status({}, { label: "admin" });
    assert.match(st.data.last_error, /PGRST secret/);
  } finally {
    if (old.e == null) delete process.env.HEART_ENABLED; else process.env.HEART_ENABLED = old.e;
    if (old.s == null) delete process.env.HEART_SHADOW; else process.env.HEART_SHADOW = old.s;
  }
});

// ═══ #10 batalkan penyesuaian payroll ════════════════════════
test("#10 heart_finance_void: hapus + audit; migrasi lama ditolak; alasan wajib", { skip }, async () => {
  const admin = { user_id: U(300), label: "admin" };
  const add = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 15000, month: "2026-12", note: "salah" }, admin);
  const id = add.data.id;
  assert.equal((await A.HEART_ADMIN_ACTIONS.heart_finance_void({ worker_id: W2, adjustment_id: id, reason: "" }, admin)).status, 400);
  assert.equal((await A.HEART_ADMIN_ACTIONS.heart_finance_void({ worker_id: W1, adjustment_id: id, reason: "salah nominal" }, admin)).ok, false);
  const v = await A.HEART_ADMIN_ACTIONS.heart_finance_void({ worker_id: W2, adjustment_id: id, reason: "salah nominal" }, admin);
  assert.equal(v.ok, true);
  assert.equal((await one(db, "select count(*)::int n from public.heart_payroll_adjustments where id=$1", [id])).n, 0);
  const au = await one(db, "select before, after from public.admin_audit_log where action='heart_finance_void' order by created_at desc limit 1");
  assert.equal(Number(au.before.amount_idr), 15000);
  assert.equal(au.after.reason, "salah nominal");
  assert.equal((await A.HEART_ADMIN_ACTIONS.heart_finance_void({ worker_id: W2, adjustment_id: id, reason: "lagi" }, admin)).status, 404);
  await db.query("insert into public.heart_payroll_adjustments (worker_id, month, kind, amount_idr, legacy_key) values ($1,'2026-11-01','payment',5000,'LEG-1')", [W2]);
  const legId = (await one(db, "select id from public.heart_payroll_adjustments where legacy_key='LEG-1'")).id;
  const leg = await A.HEART_ADMIN_ACTIONS.heart_finance_void({ worker_id: W2, adjustment_id: Number(legId), reason: "coba" }, admin);
  assert.match(leg.message, /migrasi sistem lama/);
});

// ═══ Audit panel 16/12: heart_finance_add — galat DB tidak dianggap sukses; request_id idempoten ═══
test("Audit 16/12: heart_finance_add gagal di DB → ditolak, tanpa audit", { skip }, async () => {
  const admin = { user_id: U(300), label: "admin" };
  const n = async () => (await one(db, "select count(*)::int n from public.admin_audit_log where action='heart_finance_add'")).n;
  const before = await n();
  await db.exec("alter table public.heart_payroll_adjustments add constraint tmp_audit_fail check (amount_idr <> 777)");
  try {
    const r = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 777, month: "2026-12" }, admin);
    assert.equal(r.ok, false);
    assert.match(r.message, /Gagal menyimpan/);
    assert.equal(await n(), before);
  } finally {
    await db.exec("alter table public.heart_payroll_adjustments drop constraint tmp_audit_fail");
  }
});

test("Audit 16/12: heart_finance_add request_id — tanpa tabel klaim tetap jalan; dengan tabel tidak dobel", { skip }, async () => {
  const admin = { user_id: U(300), label: "admin" };
  const rows = async (note) => (await one(db, "select count(*)::int n from public.heart_payroll_adjustments where worker_id=$1 and note=$2", [W2, note])).n;
  const rid = U(9001);
  assert.equal((await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 1000, month: "2026-12", note: "rid", request_id: "bukan-uuid" }, admin)).status, 400);
  // Migrasi 2026121602 belum di-apply → aksi tetap tercatat (tanpa pengaman dobel).
  const pre = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 1000, month: "2026-12", note: "tanpa-tabel", request_id: rid }, admin);
  assert.equal(pre.ok, true, pre.message);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121602_admin_request_claims.sql"), "utf8"));
  const a = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 1000, month: "2026-12", note: "rid", request_id: rid }, admin);
  const b = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 1000, month: "2026-12", note: "rid", request_id: rid.toUpperCase() }, admin);
  assert.equal(a.ok, true, a.message);
  assert.equal(b.ok, true, b.message);
  assert.match(b.message, /Sudah diproses sebelumnya/);
  assert.equal(b.data.id, a.data.id);
  assert.equal(b.data.duplicate, true);
  assert.equal(await rows("rid"), 1);
  assert.match(b.message, /Yang tersimpan: bonus Rp1\.000 untuk /);
  // Id sama tapi nominal diubah → ditolak jelas (yang tersimpan = isian awal), tidak ada entri baru.
  const ch = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 2000, month: "2026-12", note: "rid", request_id: rid }, admin);
  assert.equal(ch.status, 409);
  assert.match(ch.message, /TIDAK disimpan.*bonus Rp1\.000 untuk /);
  assert.equal(await rows("rid"), 1);
  // Gagal pasti (DB menolak) → klaim dilepas, id yang sama boleh diulang.
  const rid2 = U(9002);
  await db.exec("alter table public.heart_payroll_adjustments add constraint tmp_audit_fail check (amount_idr <> 778)");
  const f = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 778, month: "2026-12", note: "rid2", request_id: rid2 }, admin);
  await db.exec("alter table public.heart_payroll_adjustments drop constraint tmp_audit_fail");
  assert.equal(f.ok, false);
  const g = await A.HEART_ADMIN_ACTIONS.heart_finance_add({ worker_id: W2, kind: "bonus", amount: 778, month: "2026-12", note: "rid2", request_id: rid2 }, admin);
  assert.equal(g.ok, true, g.message);
  assert.equal(await rows("rid2"), 1);
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121602_admin_request_claims_rollback.sql"), "utf8"));
});

// ═══ Parity 16/12: tab Selesai (order selesai + cari + Muat lagi), reorder, refund di Upah ═══
test("Parity 16/12: my_history view=orders — urut terbaru, cari, offset; reorder_code; payroll refund + nama pembeli", { skip }, async () => {
  const w = await worker(W1);
  const prev = await newOrder({ name: "Lama", status: "done" });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(await newOrder({ name: `Selesai${i}`, status: "done" }));
  for (let i = 0; i < ids.length; i++) await db.query(`update public.heart_orders set completed_at = now() + ($2 || ' minutes')::interval, rating = 5, feedback = 'mantap' where order_id = $1`, [ids[i], String(i + 10)]);
  await db.query(`update public.heart_orders set reorder_of = $2 where order_id = $1`, [ids[2], prev]);
  const p1 = await A.HEART_WORKER_ACTIONS.my_history(w, { view: "orders", limit: 2 }, actor);
  assert.equal(p1.ok, true, p1.message);
  assert.equal(p1.data.rows[0].customer_name, "Selesai2"); // terbaru dulu
  assert.equal(p1.data.rows[0].reorder_code, (await one(db, `select order_code from public.orders where id=$1`, [prev])).order_code);
  assert.equal(p1.data.rows.length, 2);
  assert.equal(p1.data.next_offset, 2);
  const p2 = await A.HEART_WORKER_ACTIONS.my_history(w, { view: "orders", limit: 2, offset: 2 }, actor);
  assert.ok(p2.data.rows.length >= 1);
  const s = await A.HEART_WORKER_ACTIONS.my_history(w, { view: "orders", q: "selesai1" }, actor);
  assert.deepEqual([s.data.total, s.data.rows[0].customer_name], [1, "Selesai1"]);
  assert.doesNotMatch(JSON.stringify(p1.data), /buyer@example\.com|total_idr|worker_rate_snap/);
  // riwayat kiriman lama tetap jalan tanpa view
  const d = await A.HEART_WORKER_ACTIONS.my_history(w, { limit: 5 }, actor);
  assert.equal(d.ok, true);
  assert.ok("next_before" in d.data);
  // refund terbuka dihitung di my_payroll
  await db.query(`update public.heart_orders set complaint = 'refund_request:{"kind":"full"}' where order_id = $1`, [ids[0]]);
  const pay = await A.HEART_WORKER_ACTIONS.my_payroll(w, {}, actor);
  assert.equal(pay.data.pending_refund_requests, 1);
});
