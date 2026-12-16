// Perbaikan panel worker Heart (16/12/2026): banwave hanya mem-pause saat MASUK banwave,
// order dijeda tidak dilanjutkan diam-diam, set_status memeriksa error, telat tidak dihitung
// dobel, order web ikut selesai saat kiriman diulang, urutan payroll stabil.
// DB nyata = PGlite + migrasi Heart (data SINTETIS).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121402_heart_tahap2_guards.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(MIG) ? "PGlite/migrasi tidak tersedia" : false;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];

let db = null;
let client = null;
if (!skip) {
  const S = await import("../scripts/heart-migrate.mjs");
  db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  const { pgSupabase } = await import("./helpers/pg-supabase.js");
  client = pgSupabase(db);
}
// fail = { table, op } → operasi itu mengembalikan error (simulasi DB gagal).
let fail = null;
const boom = { data: null, error: { message: "boom" } };
const proxy = {
  from: (table) => {
    if (fail && fail.table === table) {
      const real = client.from(table);
      if (fail.op === "update") return { ...real, update: () => ({ eq: async () => boom }) };
      if (fail.op === "insert") return { ...real, insert: async () => boom };
    }
    return client.from(table);
  },
  rpc: (...a) => client.rpc(...a),
};
mock.module("../src/supabase.js", { namedExports: { supabase: proxy } });
const A = await import("../src/heart/actions.js");
const L = await import("../src/heart/logic.js");

const W1 = U(101), USER1 = U(201);
let seq = 0;
async function newOrder({ type = "instant", qty = 100, sent = 0, status = "running", daily = null, bot = false } = {}) {
  const id = U(5000 + ++seq);
  await db.query(
    `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, status, phone, email)
     values ($1, $2, 'heart-sky-service', 'Heart', 'Heart', 10000, 10000, 10000, 'fulfilling', '081234', 'b@example.com')`,
    [id, `HWF-${seq}`],
  );
  await db.query(
    `insert into public.heart_orders (order_id, product_type, qty, sent, worker_id, worker_rate_snap, queue_status, customer_name, contact, daily_limit, bot_added, bot_number, assigned_at)
     values ($1,$2,$3,$4,$5,10000,$6,'Ana','81234',$7,$8,$9, now())`,
    [id, type, qty, sent, W1, status, daily, bot, bot ? "1" : null],
  );
  return id;
}
const worker = async () => (await db.query("select * from public.heart_workers where id=$1", [W1])).rows[0];
const qs = async (id) => (await one("select queue_status from public.heart_orders where order_id=$1", [id])).queue_status;
const os = async (id) => (await one("select status::text s from public.orders where id=$1", [id])).s;
const actor = { user_id: USER1, label: "worker:Budi" };

if (!skip) {
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ('${USER1}','budi@example.com', now(), '{"provider":"google"}');
    insert into public.user_roles (user_id, role) values ('${USER1}','worker');
    insert into public.heart_workers (id, name, user_id, status, work_status, open_instant, open_special, open_reguler, open_event)
      values ('${W1}','Budi','${USER1}','active','running', true, true, true, true);
  `);
}

// ═══ #4 telat tidak dihitung dobel ═════════════════════════
test("#4 baris koreksi menyalin late → tidak menambah hitungan telat; rupiah tetap", () => {
  const at = "2026-12-12T05:00:00Z";
  const sent = { id: 1, order_id: "a", delivered_at: at, amount: 100, wage_idr: 9000, status: "sent", product_type: "instant", order_qty: 100, late: true };
  const adj = { id: 2, order_id: "a", delivered_at: "2026-12-12T06:00:00Z", amount: -20, wage_idr: -1800, status: "adjust", product_type: "instant", late: true };
  const [m] = L.payrollMonthly([sent, adj]);
  assert.equal(m.late_count, 1);
  assert.equal(m.delivery, 7200); // rupiah = sebelum perbaikan (9000 − 1800)
  assert.equal(m.total, 7200);
  assert.equal(L.isLateDelivery(sent), true);
  assert.equal(L.isLateDelivery(adj), false);
  assert.equal(L.isLateDelivery({ late: false, status: "sent" }), false);
  assert.equal(L.payrollMonthly([sent])[0].late_count, 1);
});

// ═══ #2/#3 logika murni ════════════════════════════════════
test("#3 entersBanwave hanya saat transisi; #2 pausedOrders = yang dijeda saja, tetap bukan tugas", () => {
  assert.equal(L.entersBanwave("running", "banwave"), true);
  assert.equal(L.entersBanwave("holiday", "banwave"), true);
  assert.equal(L.entersBanwave("banwave", "banwave"), false);
  assert.equal(L.entersBanwave("banwave", "running"), false);
  const rows = [{ order_id: 1, queue_status: "running" }, { order_id: 2, queue_status: "paused" }, { order_id: 3, queue_status: "expired" }];
  assert.deepEqual(L.pausedOrders(rows).map((r) => r.order_id), [2]);
  assert.deepEqual(L.pausedOrders(null), []);
  assert.equal(L.WORKER_QUEUE_STATUSES.includes("paused"), true); // ikut my_queue → banner bisa menampilkannya
  assert.equal(L.workerTask({ product_type: "reguler", queue_status: "paused", qty: 1000, sent: 0, bot_added: true, daily_limit: 25 }), null);
});

// ═══ #3 + #2 set_status ════════════════════════════════════
test("#3 ubah catatan saat sudah banwave tidak mem-pause ulang; #2 kembali Running tidak melanjutkan diam-diam", { skip }, async () => {
  const a = await newOrder({ type: "reguler", qty: 1000, daily: 25, bot: true });
  const b = await newOrder({ type: "reguler", qty: 1000, daily: 25, bot: true });
  const r1 = await A.HEART_WORKER_ACTIONS.set_status(await worker(), { status: "banwave", note: "kena ban" }, actor);
  assert.equal(r1.ok, true);
  assert.equal(r1.data.auto_paused, 2);
  assert.deepEqual([await qs(a), await qs(b)], ["paused", "paused"]);
  // Worker melanjutkan satu order (aksi yang sudah ada), lalu hanya mengubah catatan status.
  assert.equal((await A.HEART_WORKER_ACTIONS.toggle_pause(await worker(), { order_id: a }, actor)).ok, true);
  assert.equal(await qs(a), "running");
  const r2 = await A.HEART_WORKER_ACTIONS.set_status(await worker(), { status: "banwave", note: "masih ban, bot 2 aman" }, actor);
  assert.equal(r2.ok, true);
  assert.equal(r2.data.auto_paused, 0);
  assert.doesNotMatch(r2.message, /di-pause/);
  assert.equal(await qs(a), "running"); // TIDAK di-pause ulang
  assert.equal((await worker()).work_note, "masih ban, bot 2 aman");
  // Kembali Running: order b tetap dijeda, worker diberi tahu.
  const r3 = await A.HEART_WORKER_ACTIONS.set_status(await worker(), { status: "running" }, actor);
  assert.equal(r3.ok, true);
  assert.equal(await qs(b), "paused");
  assert.equal(r3.data.still_paused, 1);
  assert.match(r3.message, /1 order masih dijeda, lanjutkan di tab Order/);
  // Order dijeda ada di antrean worker (bahan banner) dan bisa dilanjutkan dengan aksi lama.
  const q = await A.HEART_WORKER_ACTIONS.my_queue(await worker());
  assert.deepEqual(L.pausedOrders(q.data.orders).map((o) => o.order_id), [b]);
  assert.equal((await A.HEART_WORKER_ACTIONS.toggle_pause(await worker(), { order_id: b }, actor)).ok, true);
  assert.equal(await qs(b), "running");
  // Arah eksplisit: layar basi minta "lanjutkan" padahal sudah berjalan → ditolak, tidak jadi pause.
  const stale = await A.HEART_WORKER_ACTIONS.toggle_pause(await worker(), { order_id: b, to: "running" }, actor);
  assert.equal(stale.ok, false);
  assert.equal(await qs(b), "running");
  assert.equal((await A.HEART_WORKER_ACTIONS.toggle_pause(await worker(), { order_id: b, to: "paused" }, actor)).ok, true);
  assert.equal((await A.HEART_WORKER_ACTIONS.toggle_pause(await worker(), { order_id: b, to: "running" }, actor)).ok, true);
  assert.equal(await qs(b), "running");
  // Masuk banwave lagi → pause lagi (transisi).
  const r4 = await A.HEART_WORKER_ACTIONS.set_status(await worker(), { status: "banwave" }, actor);
  assert.equal(r4.data.auto_paused, 2);
  await A.HEART_WORKER_ACTIONS.set_status(await worker(), { status: "running" }, actor);
  await db.query("update public.heart_orders set queue_status='cancelled' where order_id = any($1)", [[a, b]]);
});

// ═══ #8 set_status memeriksa error ═════════════════════════
test("#8 set_status: update gagal → ditolak; log gagal → ditolak & status dikembalikan", { skip }, async () => {
  const before = await worker();
  const logs = async () => (await one("select count(*)::int n from public.heart_worker_status_log where worker_id=$1", [W1])).n;
  const n0 = await logs();
  fail = { table: "heart_workers", op: "update" };
  try {
    const r = await A.HEART_WORKER_ACTIONS.set_status(before, { status: "holiday", note: "x" }, actor);
    assert.equal(r.ok, false);
    assert.match(r.message, /gagal disimpan/);
  } finally {
    fail = null;
  }
  assert.equal((await worker()).work_status, before.work_status);
  assert.equal(await logs(), n0);
  fail = { table: "heart_worker_status_log", op: "insert" };
  try {
    const r = await A.HEART_WORKER_ACTIONS.set_status(before, { status: "holiday", note: "x" }, actor);
    assert.equal(r.ok, false);
    assert.match(r.message, /gagal disimpan/);
  } finally {
    fail = null;
  }
  const after = await worker();
  assert.deepEqual([after.work_status, after.work_note], [before.work_status, before.work_note]);
  assert.equal(await logs(), n0);
  // Jalur normal tetap berhasil.
  assert.equal((await A.HEART_WORKER_ACTIONS.set_status(before, { status: before.work_status, note: before.work_note }, actor)).ok, true);
});

// ═══ #10a order web ikut selesai saat kiriman diulang ══════
test("#10a kiriman terakhir terputus sebelum finishOrder → ulang kirim menyelesaikan order web", { skip }, async () => {
  const w = await worker();
  const req = U(9901);
  const o = await newOrder({ qty: 50 });
  const r1 = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, expected_sent: 0, client_req_id: req }, actor);
  assert.equal(r1.ok, true);
  assert.equal(await os(o), "done");
  // Simulasi VPS mati sebelum finishOrder: heart done, order web masih fulfilling.
  const crash = () => db.query("update public.orders set status='fulfilling', fulfilled_at=null where id=$1", [o]);
  await crash();
  // (a) panel mengulang permintaan yang sama (angka "terkirim" lama).
  await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, expected_sent: 0, client_req_id: req }, actor);
  assert.equal(await os(o), "done");
  // (b) jalur RPC "duplicate" (tanpa expected_sent).
  await crash();
  const dup = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: o, amount: 50, client_req_id: req }, actor);
  assert.match(dup.message, /Sudah tercatat sebelumnya/);
  assert.equal(await os(o), "done");
  assert.equal((await one("select sent from public.heart_orders where order_id=$1", [o])).sent, 50); // tidak dobel
  // Kirim harian (tanpa client_req): ulang → ditolak, tapi order web diselesaikan.
  const d = await newOrder({ type: "reguler", qty: 25, daily: 25, bot: true });
  assert.equal((await A.HEART_WORKER_ACTIONS.send_today(w, { order_id: d }, actor)).ok, true);
  await db.query("update public.orders set status='fulfilling', fulfilled_at=null where id=$1", [d]);
  assert.equal((await A.HEART_WORKER_ACTIONS.send_today(w, { order_id: d }, actor)).ok, false);
  assert.equal(await os(d), "done");
  // Order yang sudah direfund/dibatalkan tidak diubah jadi done.
  await db.query("update public.orders set status='cancelled' where id=$1", [d]);
  await A.HEART_WORKER_ACTIONS.send_today(w, { order_id: d }, actor);
  assert.equal(await os(d), "cancelled");
});

// ═══ #10b urutan payroll stabil ════════════════════════════
test("#10b paging payroll: delivered_at + id sebagai pemutus seri", () => {
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function payrollDeliveryRows"), src.indexOf("async function pendingRefundRequests"));
  assert.equal((fn.match(/\.order\("delivered_at"\)\.order\("id"\)/g) || []).length, 2);
  assert.equal((fn.match(/\.order\("delivered_at"\)(?!\.order\("id"\))/g) || []).length, 0);
});
