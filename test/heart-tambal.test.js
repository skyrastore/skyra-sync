// Heart "Tambal" (21/12/2026) — kiriman susulan hari terlewat, khusus admin, order Reguler.
// Logika murni (L.tambalPlan / tambalPauseIntervals) + RPC heart_tambal_delivery & aksi VPS di
// PGlite (migrasi Heart + 2026121402 + 2026122102, data SINTETIS).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const GUARDS = path.join(DIR, "migrations/2026121402_heart_tahap2_guards.sql");
const MIG = path.join(DIR, "migrations/2026122102_heart_tambal.sql");
const RB = path.join(DIR, "rollback/2026122102_heart_tambal_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const missing = !PGlite ? "PGlite tidak terpasang (npm ci)" : !fs.existsSync(MIG) ? `migrasi 2026122102 tidak ada di ${DIR}` : null;
if (missing) test("tes Tambal Heart butuh PGlite + migrasi", () => assert.fail(missing));
const skip = missing || false;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];
const DAY = 864e5;

let db = null;
let client = null;
if (!skip) {
  const S = await import("../scripts/heart-migrate.mjs");
  db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(GUARDS, "utf8"));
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

const W1 = U(101), W2 = U(102), USER1 = U(201), ADMIN = U(301);
const admin = { user_id: ADMIN, label: "admin:owner" };
const ADM = A.HEART_ADMIN_ACTIONS;
let seq = 0;
const RESET = 15;
// Hari Sky ke-n sebelum hari ini (0 = hari ini), dan waktu di tengah hari Sky itu.
const skyDayAgo = (n) => L.skyDay(new Date(L.skyDayStart(new Date(), RESET).getTime() - n * DAY), RESET);
const midDayAgo = (n) => new Date(L.skyDayStart(new Date(), RESET).getTime() - n * DAY + 6 * 3600e3);

async function newOrder({ type = "reguler", qty = 500, sent = 0, worker = W1, status = "running", daily = 25, bot = true, startDaysAgo = 5, source = "web", rate = 10000 } = {}) {
  const id = U(5000 + ++seq);
  await db.query(
    `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, status, phone, email)
     values ($1, $2, 'heart-sky-service', 'Heart', 'Heart', 10000, 10000, 10000, 'fulfilling', '081234', 'buyer@example.com')`,
    [id, `HTB-${seq}`],
  );
  const start = midDayAgo(startDaysAgo);
  await db.query(
    `insert into public.heart_orders (order_id, product_type, qty, sent, worker_id, worker_rate_snap, queue_status, customer_name, contact, daily_limit, bot_added, bot_added_at, bot_number, assigned_at, source)
     values ($1,$2,$3,$4,$5,$6,$7,'Ana','81234',$8,$9,$10,'7',$10,$11)`,
    [id, type, qty, sent, worker, rate, status, daily, bot, start.toISOString(), source],
  );
  return id;
}
// Kiriman harian normal pada hari Sky ke-n yang lalu.
async function deliver(id, daysAgo, amount = 25, { reason = null, worker = W1 } = {}) {
  const at = midDayAgo(daysAgo);
  const r = await db.query(
    `insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status, reason, rate_snap, wage_idr)
     values ($1,$2,'reguler',$3,$4,$5,'sent',$6,10000,$7) returning id`,
    [id, worker, at.toISOString(), skyDayAgo(daysAgo), amount, reason, amount * 100],
  );
  await db.query(`update public.heart_orders set sent = sent + $2, last_delivery_at = greatest(coalesce(last_delivery_at, $3), $3) where order_id = $1`, [id, amount, at.toISOString()]);
  return r.rows[0].id;
}
const heart = (id) => one(db, `select * from public.heart_orders where order_id=$1`, [id]);
const rid = () => crypto.randomUUID();

if (!skip) {
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ('${USER1}','budi@example.com', now(), '{"provider":"google"}');
    insert into public.user_roles (user_id, role) values ('${USER1}','worker');
    insert into public.heart_workers (id, name, user_id, status, work_status, open_instant, open_special, open_reguler, open_event)
      values ('${W1}','Budi','${USER1}','active','running', true, true, true, true),
             ('${W2}','Sari',null,'active','running', true, true, true, true);
  `);
}

// ═══ Logika murni ═══════════════════════════════════════════
const NOW = new Date("2026-12-21T05:00:00Z"); // 21/12 12:00 WIB → hari Sky 2026-12-20
const hBase = { order_id: "o", product_type: "reguler", worker_id: "w", queue_status: "running", bot_added: true, qty: 500, sent: 50, daily_limit: 25, bot_added_at: "2026-12-16T05:00:00Z" }; // hari Sky 15/12
const row = (id, sky_day, amount = 25, o = {}) => ({ id, sky_day, amount, status: "sent", adjusts_id: null, ...o });

test("tambalPlan: hari terlewat = hari Sky sejak bot di-add s.d. kemarin tanpa kiriman; hari ini tidak dihitung", () => {
  // hari Sky 15,16,17,18,19 jatuh tempo (20 = hari ini). Terkirim 15 & 17.
  const p = L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-15"), row(2, "2026-12-17")], now: NOW, resetHour: 15 });
  assert.deepEqual([p.ok, p.missed, p.due_days, p.covered_days, p.paused_days], [true, 3, 5, 2, 0]);
  assert.deepEqual(p.days, ["2026-12-16", "2026-12-18", "2026-12-19"]);
  assert.equal(p.amount, 25);
  // kiriman HARI INI tidak menutup hari lalu dan tidak menambah hari terlewat
  const p2 = L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-15"), row(2, "2026-12-17"), row(3, "2026-12-20")], now: NOW, resetHour: 15 });
  assert.deepEqual(p2.days, p.days);
  // semua hari terisi → tidak ada
  const full = ["15", "16", "17", "18", "19"].map((d, i) => row(i + 1, `2026-12-${d}`));
  const p3 = L.tambalPlan({ h: hBase, deliveries: full, now: NOW, resetHour: 15 });
  assert.deepEqual([p3.ok, p3.missed, p3.why], [false, 0, "Tidak ada hari terlewat."]);
  // bot baru di-add hari ini → belum ada hari jatuh tempo
  assert.equal(L.tambalPlan({ h: { ...hBase, bot_added_at: "2026-12-21T04:00:00Z" }, deliveries: [], now: NOW, resetHour: 15 }).missed, 0);
});

test("tambalPlan: kiriman yang di-void dihitung kosong; baris tambal menutup harinya; kiriman gabungan (backfill) menutup beberapa hari", () => {
  const dels = [row(1, "2026-12-15"), row(2, "2026-12-16"), { id: 3, sky_day: "2026-12-18", amount: -25, status: "adjust", adjusts_id: 2 }];
  assert.deepEqual(L.tambalPlan({ h: hBase, deliveries: dels, now: NOW, resetHour: 15 }).days, ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19"]);
  const withTambal = [row(1, "2026-12-15"), row(2, "2026-12-16", 25, { reason: L.TAMBAL_REASON })];
  assert.deepEqual(L.tambalPlan({ h: hBase, deliveries: withTambal, now: NOW, resetHour: 15 }).days, ["2026-12-17", "2026-12-18", "2026-12-19"]);
  // backfill 75 heart (3 hari) tercatat di hari 19 → menutup 19 + dua hari kosong terawal
  const backfill = [row(1, "2026-12-15"), row(2, "2026-12-19", 75, { reason: "Backfill - Admin recorded missing delivery" })];
  assert.deepEqual(L.tambalPlan({ h: hBase, deliveries: backfill, now: NOW, resetHour: 15 }).days, ["2026-12-18"]);
  assert.equal(L.isTambalDelivery({ status: "sent", reason: "Tambal (admin)" }), true);
  assert.equal(L.isTambalDelivery({ status: "sent", reason: "Backfill - Admin recorded missing delivery" }), false);
  assert.equal(L.isTambalDelivery({ status: "adjust", reason: "Tambal (admin)" }), false);
  assert.equal(L.isTambalDelivery({ status: "sent", reason: null }), false);
});

test("tambalPlan: dibatasi sisa order (tidak bisa mengirim lebih cepat); hari jeda ≥ 12 jam tidak dihitung terlewat", () => {
  // sisa 30, limit 25 → paling banyak 2 hari (25 + 5); yang dipakai hari TERBARU
  const p = L.tambalPlan({ h: { ...hBase, qty: 80, sent: 50 }, deliveries: [row(1, "2026-12-15")], now: NOW, resetHour: 15 });
  assert.deepEqual([p.missed, p.days, p.left], [2, ["2026-12-18", "2026-12-19"], 30]);
  // jeda dari 17/12 16:00 WIB s.d. 19/12 16:00 WIB → hari Sky 17 & 18 (≥ 12 jam) dimaafkan, 16 & 19 tidak
  const pause = [[Date.parse("2026-12-17T09:00:00Z"), Date.parse("2026-12-19T09:00:00Z")]];
  const q = L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-15")], pauseIntervals: pause, now: NOW, resetHour: 15 });
  assert.deepEqual([q.days, q.paused_days], [["2026-12-16", "2026-12-19"], 2]);
  // jeda singkat (< 12 jam) tidak memaafkan
  const short = [[Date.parse("2026-12-17T09:00:00Z"), Date.parse("2026-12-17T12:00:00Z")]];
  assert.equal(L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-15")], pauseIntervals: short, now: NOW, resetHour: 15 }).missed, 4);
});

test("tambalPlan: awal hitungan konservatif — kiriman live pertama; masa sistem lama (migrasi) tidak dihitung; tanpa kiriman → hari bot di-add", () => {
  // bot di-add 15/12, kiriman live pertama baru hari Sky 17 → 15 & 16 TIDAK dianggap terlewat
  const late = L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-17")], now: NOW, resetHour: 15 });
  assert.deepEqual([late.from_day, late.due_days, late.days], ["2026-12-17", 3, ["2026-12-18", "2026-12-19"]]);
  // order lama: bot_added_at hanya tanggal (00:00 WIB → hari Sky sebelumnya), kiriman lama bolong
  // di masa sistem lama; setelah pindah sistem ada kiriman live 17 → hanya 18 & 19 yang dihitung
  const old = { ...hBase, bot_added_at: "2026-12-09T17:00:00Z" }; // 10/12 00:00 WIB → hari Sky 09
  const mig = (id, d) => row(id, d, 25, { source: "migrated" });
  const p = L.tambalPlan({ h: old, deliveries: [mig(1, "2026-12-10"), mig(2, "2026-12-12"), mig(3, "2026-12-13"), row(4, "2026-12-17", 25, { source: "live" })], now: NOW, resetHour: 15 });
  assert.deepEqual([p.from_day, p.days], ["2026-12-17", ["2026-12-18", "2026-12-19"]]);
  // hanya kiriman lama → mulai sehari setelah kiriman lama terakhir
  const q = L.tambalPlan({ h: old, deliveries: [mig(1, "2026-12-10"), mig(2, "2026-12-16")], now: NOW, resetHour: 15 });
  assert.deepEqual([q.from_day, q.days], ["2026-12-17", ["2026-12-17", "2026-12-18", "2026-12-19"]]);
  // belum ada kiriman sama sekali → sejak hari bot di-add
  const none = L.tambalPlan({ h: hBase, deliveries: [], now: NOW, resetHour: 15 });
  assert.deepEqual([none.from_day, none.missed], ["2026-12-15", 5]);
  // baris tambal tidak menggeser awal hitungan: menambal hari terbaru tidak menghapus hari lama
  const tb = L.tambalPlan({ h: hBase, deliveries: [row(1, "2026-12-19", 25, { reason: L.TAMBAL_REASON })], now: NOW, resetHour: 15 });
  assert.deepEqual([tb.from_day, tb.days], ["2026-12-15", ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"]]);
  // kiriman sebelum bot di-add ulang (reassign) tidak ikut
  const re = L.tambalPlan({ h: { ...hBase, bot_added_at: "2026-12-18T10:00:00Z" }, deliveries: [row(1, "2026-12-15"), row(2, "2026-12-16")], now: NOW, resetHour: 15 });
  assert.deepEqual([re.from_day, re.days], ["2026-12-18", ["2026-12-18", "2026-12-19"]]);
});

test("tambalPlan: status yang tidak boleh — bukan reguler, dijeda, selesai/batal/antre, bot belum, tanpa worker, sisa 0", () => {
  const why = (patch) => L.tambalPlan({ h: { ...hBase, ...patch }, deliveries: [], now: NOW, resetHour: 15 });
  for (const type of ["instant", "special", "event"]) assert.match(why({ product_type: type }).why, /hanya untuk order Reguler/);
  assert.match(why({ queue_status: "paused" }).why, /dijeda/);
  for (const s of ["done", "cancelled", "waiting", "expired", "preorder"]) assert.equal(why({ queue_status: s }).ok, false, s);
  assert.match(why({ bot_added: false }).why, /Bot belum/);
  assert.match(why({ worker_id: null }).why, /belum punya worker/);
  assert.match(why({ sent: 500 }).why, /Tidak ada sisa/);
  assert.match(why({ daily_limit: 0 }).why, /Limit harian 0/);
  assert.equal(L.tambalPlan({ h: null }).ok, false);
});

test("tambalPauseIntervals: status kerja worker ≠ running + jeda order (audit); jeda otomatis banwave sampai dilanjutkan", () => {
  const t = (s) => Date.parse(s);
  const log = [{ status: "holiday", at: "2026-12-10T00:00:00Z" }, { status: "running", at: "2026-12-12T00:00:00Z" }, { status: "banwave", at: "2026-12-14T00:00:00Z" }, { status: "running", at: "2026-12-15T00:00:00Z" }];
  // order dijeda manual 16→17; banwave 14 mem-pause otomatis, dilanjutkan worker 15/12 12:00 (tanpa event 'paused')
  const ev = [{ at: "2026-12-15T12:00:00Z", to: "running" }, { at: "2026-12-16T00:00:00Z", to: "paused" }, { at: "2026-12-17T00:00:00Z", to: "running" }, { at: "2026-12-20T00:00:00Z", to: "paused" }];
  const iv = L.tambalPauseIntervals(log, ev, new Date("2026-12-21T00:00:00Z"));
  assert.deepEqual(iv, [
    [t("2026-12-10T00:00:00Z"), t("2026-12-12T00:00:00Z")],
    [t("2026-12-14T00:00:00Z"), t("2026-12-15T00:00:00Z")],
    [t("2026-12-14T00:00:00Z"), t("2026-12-15T12:00:00Z")],
    [t("2026-12-16T00:00:00Z"), t("2026-12-17T00:00:00Z")],
    [t("2026-12-20T00:00:00Z"), t("2026-12-21T00:00:00Z")],
  ]);
  assert.deepEqual(L.tambalPauseIntervals([], [], new Date()), []);
  // worker masih libur sampai sekarang → selang terbuka sampai now
  assert.deepEqual(L.tambalPauseIntervals([{ status: "holiday", at: "2026-12-20T00:00:00Z" }], [], new Date("2026-12-21T00:00:00Z")), [[t("2026-12-20T00:00:00Z"), t("2026-12-21T00:00:00Z")]]);
});

// ═══ Tanpa migrasi (VPS di-deploy lebih dulu) ═══════════════
test("VPS sebelum migrasi: info tetap terbaca, Tambal ditolak 'belum aktif', tidak ada yang tercatat", { skip }, async () => {
  const id = await newOrder({ startDaysAgo: 3 });
  const info = await ADM.heart_tambal_info({ order_id: id });
  assert.equal(info.ok, true);
  assert.equal(info.data.missed, 3);
  const r = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 0, client_req_id: rid() }, admin);
  assert.deepEqual([r.ok, r.status], [false, 503]);
  assert.match(r.message, /belum aktif/);
  assert.equal((await one(db, `select count(*)::int n from public.heart_deliveries where order_id=$1`, [id])).n, 0);
  assert.equal((await heart(id)).sent, 0);
  await db.exec(fs.readFileSync(MIG, "utf8"));
});

// ═══ Aksi + RPC ═════════════════════════════════════════════
test("Tambal 1 hari: baris 'sent' ber-reason Tambal di hari terlewat, upah normal, jatah kirim hari ini utuh, audit admin", { skip }, async () => {
  const id = await newOrder({ startDaysAgo: 4, rate: 12000 }); // jatuh tempo: hari −4,−3,−2,−1
  await deliver(id, 4);
  await deliver(id, 2);
  const before = await heart(id);
  const info = (await ADM.heart_tambal_info({ order_id: id })).data;
  assert.deepEqual([info.available, info.missed, info.amount_per_day, info.worker_name, info.rate_per_100, info.wage_per_day, info.expected_sent, info.unpaid_migrated], [true, 2, 25, "Budi", 12000, 3000, 50, false]);
  assert.deepEqual(info.days, [skyDayAgo(3), skyDayAgo(1)]);
  // menambal 1 hari = hari terlewat TERBARU (kemarin) lebih dulu
  const req = rid();
  const r = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 50, client_req_id: req, note: "lupa tekan kirim" }, admin);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /Tambal 1 hari \(25 heart\) atas nama Budi/);
  const d = await one(db, `select *, sky_day::text sky from public.heart_deliveries where order_id=$1 and reason is not null`, [id]);
  assert.deepEqual([d.status, d.source, d.amount, d.reason, d.late, Number(d.rate_snap), Number(d.wage_idr), d.worker_id, d.created_by, d.client_req_id, d.product_type], ["sent", "live", 25, "Tambal (admin)", false, 12000, 3000, W1, ADMIN, req, "reguler"]);
  assert.equal(d.sky, skyDayAgo(1));
  assert.ok(Date.now() - new Date(d.delivered_at).getTime() < 60_000); // payroll bulan berjalan
  const after = await heart(id);
  assert.deepEqual([after.sent, after.queue_status], [75, "running"]);
  assert.equal(new Date(after.last_delivery_at).getTime(), new Date(before.last_delivery_at).getTime()); // tidak disentuh
  // kirim harian HARI INI masih bisa (tidak memakai jatah)
  const w = await one(db, `select * from public.heart_workers where id=$1`, [W1]);
  const today = await A.HEART_WORKER_ACTIONS.send_today(w, { order_id: id }, { user_id: USER1, label: "worker:Budi" });
  assert.equal(today.ok, true, today.message);
  assert.equal((await heart(id)).sent, 100);
  // dan setelah kirim harian, tambal hari terlewat yang tersisa tetap bisa
  const r2 = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 100, client_req_id: rid() }, admin);
  assert.equal(r2.ok, true, r2.message);
  assert.equal((await ADM.heart_tambal_info({ order_id: id })).data.missed, 0);
  // audit: aksi, admin, worker, catatan
  const au = (await db.query(`select admin_user_id, admin_label, source, action, before, after from public.admin_audit_log where order_id=$1 and action='heart_tambal' order by created_at`, [id])).rows;
  assert.equal(au.length, 2);
  assert.deepEqual([au[0].admin_user_id, au[0].admin_label, au[0].source, au[0].before.sent, au[0].after.sent, au[0].after.days, au[0].after.worker, au[0].after.note, au[0].after.wage_idr], [ADMIN, "admin:owner", "heart_admin", 50, 75, 1, "Budi", "lupa tekan kirim", 3000]);
  assert.deepEqual(au[0].after.sky_days, [skyDayAgo(1)]);
  assert.deepEqual(au[1].after.sky_days, [skyDayAgo(3)]);
  // payroll: baris tambal dibayar seperti kiriman biasa dan ditandai di rincian
  const pd = (await ADM.heart_payroll_detail({ worker_id: W1, month: L.monthKeyWib(new Date()) })).data;
  const po = pd.orders.find((x) => x.order_id === id);
  assert.equal(po.tambal, 2);
  const hist = (await A.HEART_WORKER_ACTIONS.my_history(w, {}, {})).data.rows.filter((x) => x.order_id === id && x.tambal);
  assert.deepEqual([hist.length, hist[0].wage_idr, hist[0].reason], [2, 3000, "Tambal (admin)"]);
  const det = (await A.HEART_WORKER_ACTIONS.order_detail(w, { order_id: id }, {})).data.deliveries;
  assert.equal(det.filter((x) => x.tambal).length, 2);
  assert.doesNotMatch(JSON.stringify([hist, det]), /lupa tekan kirim|admin:owner/); // catatan admin tidak ke worker
});

test("Tambal idempoten: client_req_id sama → satu kali; expected_sent basi → ditolak; hari sudah terisi → ditolak RPC", { skip }, async () => {
  const id = await newOrder({ startDaysAgo: 3 });
  const req = rid();
  const [a, b] = await Promise.all([
    ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 0, client_req_id: req }, admin),
    ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 0, client_req_id: req }, admin),
  ]);
  assert.equal(a.ok && b.ok, true, `${a.message} | ${b.message}`);
  assert.equal([a, b].filter((x) => x.data?.duplicate).length, 1);
  assert.equal((await heart(id)).sent, 25);
  const again = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 0, client_req_id: req }, admin);
  assert.equal(again.data.duplicate, true);
  assert.match(again.message, /sudah tercatat/);
  // klik baru dengan angka basi
  const stale = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 0, client_req_id: rid() }, admin);
  assert.equal(stale.ok, false);
  assert.match(stale.message, /muat ulang/);
  // dua klik BERBEDA bersamaan dengan angka yang sama → hanya satu yang tercatat
  const [c, d] = await Promise.all([
    ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 25, client_req_id: rid() }, admin),
    ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 25, client_req_id: rid() }, admin),
  ]);
  assert.equal([c, d].filter((x) => x.ok).length, 1, `${c.message} | ${d.message}`);
  assert.equal((await heart(id)).sent, 50);
  assert.equal((await one(db, `select count(*)::int n from public.heart_deliveries where order_id=$1`, [id])).n, 2);
  // RPC langsung: hari yang sudah terisi / hari ini / hari dobel / tanpa expected_sent
  const call = (o) => client.rpc("heart_tambal_delivery", { p_order: id, p_worker: W1, p_amount: 25, p_rate: 10000, p_sky_days: [skyDayAgo(1)], p_today: skyDayAgo(0), p_bot: null, p_by: null, p_expected_sent: 50, p_client_req: null, ...o });
  assert.equal((await call({})).data.code, "day_taken"); // hari −1 sudah ditambal
  assert.equal((await call({ p_sky_days: [skyDayAgo(3), skyDayAgo(2)] })).data.code, "day_taken"); // salah satu terisi → semua ditolak
  assert.equal((await call({ p_sky_days: [skyDayAgo(0)] })).data.code, "bad_days"); // hari Sky berjalan
  assert.equal((await call({ p_sky_days: [skyDayAgo(3), skyDayAgo(3)] })).data.code, "bad_days");
  assert.equal((await call({ p_sky_days: [] })).data.code, "bad_days");
  assert.equal((await call({ p_sky_days: [skyDayAgo(3)], p_expected_sent: null })).data.code, "stale_sent");
  assert.equal((await call({ p_sky_days: [skyDayAgo(3)], p_worker: W2 })).data.code, "not_yours");
  assert.equal((await call({ p_sky_days: [skyDayAgo(3)], p_amount: 0 })).data.code, "bad_amount");
  assert.equal((await heart(id)).sent, 50);
  // validasi input aksi
  assert.equal((await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 50 }, admin)).status, 400); // tanpa client_req_id
  assert.equal((await ADM.heart_tambal({ order_id: id, days: 1, client_req_id: rid() }, admin)).status, 400); // tanpa expected_sent
  assert.equal((await ADM.heart_tambal({ order_id: id, days: 0, expected_sent: 50, client_req_id: rid() }, admin)).status, 400);
  assert.equal((await ADM.heart_tambal({ order_id: id, days: 99, expected_sent: 50, client_req_id: rid() }, admin)).status, 400);
});

test("Tambal beberapa hari: satu baris per hari, tidak melebihi jumlah hari terlewat maupun sisa; menutup order → alur selesai biasa", { skip }, async () => {
  const id = await newOrder({ startDaysAgo: 4, qty: 60, daily: 25 }); // sisa 60 → maks 3 hari (25+25+10)
  const info = (await ADM.heart_tambal_info({ order_id: id })).data;
  assert.deepEqual([info.missed, info.max_days], [3, 3]);
  const over = await ADM.heart_tambal({ order_id: id, days: 4, expected_sent: 0, client_req_id: rid() }, admin);
  assert.equal(over.ok, false);
  assert.match(over.message, /hanya 3/);
  const r = await ADM.heart_tambal({ order_id: id, days: 3, expected_sent: 0, client_req_id: rid() }, admin);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /order selesai/);
  const rows = (await db.query(`select amount, sky_day::text d, wage_idr::int w, client_req_id from public.heart_deliveries where order_id=$1 order by sky_day`, [id])).rows;
  assert.deepEqual(rows.map((x) => x.amount), [25, 25, 10]);
  assert.deepEqual(rows.map((x) => x.d), [skyDayAgo(3), skyDayAgo(2), skyDayAgo(1)]); // 3 hari terbaru dari 4
  assert.deepEqual(rows.map((x) => x.w), [2500, 2500, 1000]);
  assert.equal(rows.filter((x) => x.client_req_id).length, 1);
  const h = await heart(id);
  assert.deepEqual([h.sent, h.queue_status, !!h.completed_at], [60, "done", true]);
  const o = await one(db, `select status::text s, fulfilled_at from public.orders where id=$1`, [id]);
  assert.deepEqual([o.s, !!o.fulfilled_at], ["done", true]);
  assert.equal((await one(db, `select count(*)::int n from public.admin_audit_log where order_id=$1 and action='heart_order_done'`, [id])).n, 1);
  // order selesai → tidak bisa ditambal lagi
  const done = await ADM.heart_tambal({ order_id: id, days: 1, expected_sent: 60, client_req_id: rid() }, admin);
  assert.equal(done.ok, false);
  assert.equal((await ADM.heart_tambal_info({ order_id: id })).data.available, false);
});

test("Tambal ditolak: order dijeda / bukan reguler / bot belum / tanpa worker / worker nonaktif / tidak ada hari terlewat; order Migrated upah Rp0", { skip }, async () => {
  const none = (r) => { assert.equal(r.ok, false, r.message); return r.message; };
  const go = (id, sent = 0) => ADM.heart_tambal({ order_id: id, days: 1, expected_sent: sent, client_req_id: rid() }, admin);
  const paused = await newOrder({ status: "paused" });
  assert.match(none(await go(paused)), /dijeda/);
  assert.equal((await heart(paused)).queue_status, "paused"); // tidak disentuh
  assert.match(none(await go(await newOrder({ type: "instant", daily: null }))), /Reguler/);
  assert.match(none(await go(await newOrder({ type: "event", daily: 50 }))), /Reguler/);
  assert.match(none(await go(await newOrder({ bot: false }))), /Bot belum/);
  for (const s of ["done", "cancelled", "waiting"]) none(await go(await newOrder({ status: s })));
  const noWorker = await newOrder({ worker: null, status: "waiting" });
  assert.equal((await go(noWorker)).status, 409);
  assert.equal((await ADM.heart_tambal_info({ order_id: noWorker })).status, 409);
  const fresh = await newOrder({ startDaysAgo: 0 });
  assert.match(none(await go(fresh)), /Tidak ada hari terlewat/);
  assert.equal((await ADM.heart_tambal_info({ order_id: U(999999) })).status, 404);
  assert.equal((await ADM.heart_tambal_info({ order_id: "x" })).status, 400);
  // worker resigning → ditolak (kiriman baru tidak dicatat atas nama worker yang sudah keluar)
  const resign = await newOrder({ worker: W2 });
  await db.query(`update public.heart_workers set status='resigning' where id=$1`, [W2]);
  assert.match(none(await go(resign)), /Sari.*resigning/);
  await db.query(`update public.heart_workers set status='active' where id=$1`, [W2]);
  // order lama bertipe Migrated: boleh ditambal, upah tetap Rp0 (aturan payroll lama)
  const mig = await newOrder({ source: "migrated", startDaysAgo: 2 });
  const info = (await ADM.heart_tambal_info({ order_id: mig })).data;
  assert.deepEqual([info.unpaid_migrated, info.rate_per_100, info.wage_per_day], [true, 0, 0]);
  assert.equal((await go(mig)).ok, true);
  assert.equal(Number((await one(db, `select wage_idr from public.heart_deliveries where order_id=$1`, [mig])).wage_idr), 0);
  // jeda order yang tercatat di audit memaafkan harinya
  const pz = await newOrder({ startDaysAgo: 3 });
  await db.query(`insert into public.admin_audit_log (admin_label, source, action, order_id, before, after, created_at) values ('worker:Budi','heart_worker','heart_pause_toggle',$1,'{"queue_status":"running"}','{"queue_status":"paused"}',$2), ('worker:Budi','heart_worker','heart_pause_toggle',$1,'{"queue_status":"paused"}','{"queue_status":"running"}',$3)`, [pz, new Date(L.skyDayStart(new Date(), RESET).getTime() - 2 * DAY).toISOString(), new Date(L.skyDayStart(new Date(), RESET).getTime() - DAY).toISOString()]);
  const pi = (await ADM.heart_tambal_info({ order_id: pz })).data;
  assert.deepEqual([pi.missed, pi.paused_days, pi.days], [2, 1, [skyDayAgo(3), skyDayAgo(1)]]);
});

test("Tambal HANYA aksi admin: tidak ada di aksi worker; ditolak di mode bayangan; rollback bersih & bisa di-apply ulang", { skip }, async () => {
  for (const k of Object.keys(A.HEART_WORKER_ACTIONS)) assert.doesNotMatch(k, /tambal/i);
  assert.equal(typeof ADM.heart_tambal, "function");
  assert.equal(typeof ADM.heart_tambal_info, "function");
  const API = await import("../src/heart/api.js");
  assert.equal(API.shadowRefusesAdmin("heart_tambal", true), true);
  assert.equal(API.shadowRefusesAdmin("heart_tambal_info", true), true);
  const fn = `public.heart_tambal_delivery(uuid,uuid,int,numeric,jsonb,date,text,uuid,int,uuid,text)`;
  const a = await one(db, `select has_function_privilege('anon','${fn}','execute') a, has_function_privilege('authenticated','${fn}','execute') b, has_function_privilege('service_role','${fn}','execute') c`);
  assert.deepEqual([a.a, a.b, a.c], [false, false, true]);
  const kept = (await one(db, `select count(*)::int n from public.heart_deliveries where reason like 'Tambal (admin)%'`)).n;
  await db.exec(fs.readFileSync(RB, "utf8"));
  assert.equal((await one(db, `select count(*)::int n from pg_proc where proname='heart_tambal_delivery'`)).n, 0);
  assert.equal((await one(db, `select count(*)::int n from public.heart_deliveries where reason like 'Tambal (admin)%'`)).n, kept); // data tetap
  await db.exec(fs.readFileSync(MIG, "utf8"));
  await db.exec(fs.readFileSync(MIG, "utf8"));
  assert.equal((await one(db, `select count(*)::int n from pg_proc where proname='heart_tambal_delivery'`)).n, 1);
});
