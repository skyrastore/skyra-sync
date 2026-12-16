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

// ═══ Mode admin: administrator beraksi atas nama worker (?as=) ═════════
// Lewat HTTP bridge (handleWorkerAction): cek administrator diulang di VPS, pekerjaan
// tercatat pada worker sasaran (upah), audit = admin + penanda "atas nama".
test("mode admin: admin boleh aksi tulis atas nama worker; non-admin ditolak; audit + upah ke worker", { skip }, async () => {
  const crypto = await import("node:crypto");
  const API = await import("../src/heart/api.js");
  const ADMIN = U(301), W2 = U(102), USER2 = U(202);
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ('${ADMIN}','owner@example.com', now(), '{"provider":"google"}'), ('${USER2}','citra@example.com', now(), '{"provider":"google"}');
    insert into public.user_roles (user_id, role) values ('${ADMIN}','administrator'), ('${USER2}','worker');
    insert into public.heart_workers (id, name, user_id, status, work_status, open_instant, open_special, open_reguler, open_event)
      values ('${W2}','Citra','${USER2}','active','running', true, true, true, true);
    update public.heart_workers set work_status='running', work_note=null where id='${W1}';
  `);
  process.env.GATEWAY_BRIDGE_SECRET = "s3cret-test";
  const saved = { e: process.env.HEART_ENABLED, s: process.env.HEART_SHADOW };
  process.env.HEART_ENABLED = "true";
  delete process.env.HEART_SHADOW;
  const call = async (action, params, actorBody) => {
    const bodyStr = JSON.stringify({ action, params, actor: actorBody });
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    const digest = crypto.createHash("sha256").update(bodyStr, "utf8").digest("base64");
    const raw = [`Request-Id:${id}`, `Request-Timestamp:${ts}`, `Digest:${digest}`, "Request-Path:/worker/action"].join("\n");
    const headers = { signature: `HMACSHA256=${crypto.createHmac("sha256", "s3cret-test").update(raw, "utf8").digest("base64")}`, "request-id": id, "request-timestamp": ts };
    const out = [];
    await API.handleWorkerAction({ headers }, null, { readBody: async () => bodyStr, respond: (_r, s, b) => out.push([s, b]) });
    return { status: out[0][0], body: out[0][1] };
  };
  const asAdmin = { user_id: ADMIN, label: "owner@example.com", view_as_worker_id: W1 };
  const sentOf = async (id) => (await one("select sent from public.heart_orders where order_id=$1", [id])).sent;
  try {
    const o = await newOrder({ type: "instant", qty: 100 });
    // me: VPS memberi tahu panel bahwa mode admin didukung.
    const me = await call("me", {}, asAdmin);
    assert.equal(me.status, 200);
    assert.equal(me.body.data.admin_act, true);
    assert.equal((await call("me", {}, { user_id: USER1 })).body.data.admin_act, undefined); // worker biasa: tidak ada penanda

    // Non-admin (worker lain) memakai ?as= → ditolak, tidak ada efek.
    const no = await call("send_hearts", { order_id: o, amount: 40 }, { user_id: USER2, label: "citra", view_as_worker_id: W1 });
    assert.equal(no.status, 403);
    assert.equal(await sentOf(o), 0);
    // Worker sasaran tidak ada → 404.
    assert.equal((await call("send_hearts", { order_id: o, amount: 40 }, { ...asAdmin, view_as_worker_id: U(999) })).status, 404);
    // Order worker LAIN tidak bisa disentuh lewat panel worker ini (kepemilikan tetap dicek).
    const other = await newOrder({ type: "instant", qty: 100 });
    await db.query("update public.heart_orders set worker_id=$2 where order_id=$1", [other, W2]);
    assert.equal((await call("send_hearts", { order_id: other, amount: 40 }, asAdmin)).status, 403);

    // Admin kirim atas nama Budi.
    const ok1 = await call("send_hearts", { order_id: o, amount: 40 }, asAdmin);
    assert.equal(ok1.status, 200, ok1.body.message);
    assert.equal(await sentOf(o), 40);
    const d = await one("select worker_id, created_by, wage_idr::int wage from public.heart_deliveries where order_id=$1", [o]);
    assert.equal(d.worker_id, W1); // pekerjaan milik worker
    assert.equal(d.created_by, ADMIN); // pelaku = admin
    const a = await one("select admin_user_id, admin_label, source, after from public.admin_audit_log where order_id=$1 and action='heart_delivery'", [o]);
    assert.equal(a.admin_user_id, ADMIN);
    assert.match(a.admin_label, /^admin:owner@example\.com a\.n\. worker:Budi$/);
    assert.equal(a.after.atas_nama_worker, "Budi");
    assert.equal(a.after.atas_nama_worker_id, W1);
    assert.equal(a.after.oleh_admin, true);
    assert.equal(a.after.sent, 40);
    // Upah: masuk ke Budi, tidak ke siapa pun selain dia.
    const payBudi = (await A.HEART_WORKER_ACTIONS.my_payroll(await worker(), {}, actor)).data.months;
    const sum = (ms) => ms.reduce((t, m) => t + Number(m.delivery || 0), 0);
    assert.ok(d.wage > 0);
    const before = await one("select coalesce(sum(wage_idr),0)::int s from public.heart_deliveries where worker_id=$1", [W1]);
    assert.equal(sum(payBudi), before.s);
    const w2 = (await db.query("select * from public.heart_workers where id=$1", [W2])).rows[0];
    assert.equal((await one("select count(*)::int n from public.heart_deliveries where worker_id=$1", [W2])).n, 0);
    assert.equal(sum((await A.HEART_WORKER_ACTIONS.my_payroll(w2, {}, actor)).data.months), 0);

    // Pengaturan worker (status kerja, slot) boleh + diaudit atas nama.
    const st = await call("set_status", { status: "holiday", note: "diatur admin" }, asAdmin);
    assert.equal(st.status, 200, st.body.message);
    assert.equal((await worker()).work_status, "holiday");
    const sa = await one("select admin_user_id, after from public.admin_audit_log where action='heart_work_status' and admin_user_id=$1 order by id desc limit 1", [ADMIN]);
    assert.equal(sa.after.atas_nama_worker, "Budi");
    assert.equal((await one("select created_by from public.heart_worker_status_log where worker_id=$1 order by at desc limit 1", [W1])).created_by, ADMIN);
    assert.equal((await call("set_product_status", { product: "event", status: "close" }, asAdmin)).status, 200);
    assert.equal((await worker()).open_event, false);
    await call("set_status", { status: "running" }, asAdmin);

    // Aksi worker biasa tidak berubah: label worker, tanpa penanda.
    const o2 = await newOrder({ type: "instant", qty: 100 });
    assert.equal((await call("send_hearts", { order_id: o2, amount: 10 }, { user_id: USER1 })).status, 200);
    const a2 = await one("select admin_label, after from public.admin_audit_log where order_id=$1 and action='heart_delivery'", [o2]);
    assert.equal(a2.admin_label, "worker:Budi");
    assert.equal(a2.after.atas_nama_worker, undefined);

    // Worker resigning / nonaktif: tetap hanya lihat untuk semua (termasuk admin).
    for (const s of ["resigning", "disabled"]) {
      await db.query("update public.heart_workers set status=$2 where id=$1", [W1, s]);
      const r = await call("send_hearts", { order_id: o, amount: 10 }, asAdmin);
      assert.equal(r.status, 403, s);
      assert.match(r.body.message, /hanya bisa dilihat/);
      const m = await call("me", {}, asAdmin);
      assert.equal(m.status, 200);
      assert.equal(m.body.data.admin_act, false);
    }
    await db.query("update public.heart_workers set status='active' where id=$1", [W1]);
    assert.equal(await sentOf(o), 40);

    // Mode bayangan: aksi tulis ditolak untuk admin juga; baca tetap boleh.
    process.env.HEART_SHADOW = "true";
    const sh = await call("send_hearts", { order_id: o, amount: 10 }, asAdmin);
    assert.equal(sh.status, 403);
    assert.equal(sh.body.shadow, true);
    assert.equal(await sentOf(o), 40);
  } finally {
    if (saved.e === undefined) delete process.env.HEART_ENABLED; else process.env.HEART_ENABLED = saved.e;
    if (saved.s === undefined) delete process.env.HEART_SHADOW; else process.env.HEART_SHADOW = saved.s;
  }
});

test("mode admin: penanda audit murni (withOnBehalf / onBehalfActor)", async () => {
  const X = await import("../src/act-as.js");
  const act = X.onBehalfActor("u-1", "  owner@example.com\n", { id: "w-1", name: "Budi" });
  assert.equal(act.label, "admin:owner@example.com a.n. worker:Budi");
  assert.deepEqual(X.withOnBehalf(null, act), { atas_nama_worker: "Budi", atas_nama_worker_id: "w-1", oleh_admin: true });
  assert.deepEqual(X.withOnBehalf({ a: 1 }, act), { a: 1, atas_nama_worker: "Budi", atas_nama_worker_id: "w-1", oleh_admin: true });
  assert.deepEqual(X.withOnBehalf({ a: 1 }, { user_id: "u", label: "worker:Budi" }), { a: 1 });
  assert.equal(X.withOnBehalf(undefined, null), null);
  assert.equal(X.onBehalfActor("u-1", "", { id: "w", name: "N" }).label, "admin:panel a.n. worker:N");
  assert.equal(X.actAsStatusRefusal({ status: "active" }), null);
  assert.match(X.actAsStatusRefusal({ status: "resigning" }), /resigning/);
  assert.match(X.actAsStatusRefusal({ status: "resigned" }), /nonaktif/);
});
