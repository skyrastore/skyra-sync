// QC keuangan 14/12/2026 — Heart: upah order Migrated = 0 & tampilan worker = aturan payroll,
// koreksi dibukukan di bulan kiriman asli (dibawa ke bulan berjalan bila bulan asal sudah
// dibayar), saldo minus tidak dibuang saat resign, split = jam deadline baru untuk worker
// baru; refund_order menolak legacy_paypal/legacy_wise.
// DB nyata = PGlite + migrasi Heart (repo marketplace) + sql/2026121411_*.sql (data SINTETIS).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG2 = path.join(DIR, "migrations/2026121402_heart_tahap2_guards.sql");
const SQL_ADJ = new URL("../sql/2026121411_heart_adjust_book_original_month.sql", import.meta.url);
const SQL_REFUND = new URL("../sql/2026121411_refund_order_legacy_intl.sql", import.meta.url);
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const missing = !PGlite ? "PGlite tidak terpasang (npm ci)" : !fs.existsSync(MIG2) ? `migrasi Heart tidak ada di ${DIR}` : null;
if (missing) test("tes QC keuangan Heart butuh PGlite + migrasi", () => assert.fail(missing));
const skip = missing || false;

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];

let db = null;
let client = null;
if (!skip) {
  const S = await import("../scripts/heart-migrate.mjs");
  db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(MIG2, "utf8"));
  await db.exec(fs.readFileSync(SQL_ADJ, "utf8"));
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

const W1 = U(101), W2 = U(102), USER1 = U(201);
const actor = { user_id: USER1, label: "worker:Budi" };
const admin = { user_id: U(300), label: "admin" };
let seq = 0;
async function newOrder({ type = "instant", qty = 100, sent = 0, worker = W1, source = "web", rate = 10000, assignedAgo = "0 days" } = {}) {
  const id = U(5000 + ++seq);
  await db.query(
    `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, status, phone, email)
     values ($1, $2, 'heart-sky-service', 'Heart', 'Heart', 10000, 10000, 10000, 'fulfilling', '081234', 'b@example.com')`,
    [id, `QC-${seq}`],
  );
  await db.query(
    `insert into public.heart_orders (order_id, product_type, qty, sent, worker_id, worker_rate_snap, queue_status, customer_name, contact, source, assigned_at)
     values ($1,$2,$3,$4,$5,$6,'running','Ana','81234',$7, now() - $8::interval)`,
    [id, type, qty, sent, worker, rate, source, assignedAgo],
  );
  return id;
}
const worker = async (id) => (await db.query("select * from public.heart_workers where id=$1", [id])).rows[0];

if (!skip) {
  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ('${USER1}','budi@example.com', now(), '{"provider":"google"}');
    insert into public.user_roles (user_id, role) values ('${USER1}','worker');
    insert into public.heart_workers (id, name, user_id, status, work_status, open_instant, open_special, open_reguler, open_event)
      values ('${W1}','Budi','${USER1}','active','running', true, true, true, true),
             ('${W2}','Sari',null,'active','running', true, true, true, true);
  `);
}

// ═══ #5 order Migrated: upah 0 dan tampilan = payroll ═══════════
test("#5 kiriman live pada order Migrated tercatat upah 0; history & rincian bulan = payrollMonthly", { skip }, async () => {
  const w = await worker(W1);
  const mig = await newOrder({ qty: 100, source: "migrated" });
  const r = await A.HEART_WORKER_ACTIONS.send_hearts(w, { order_id: mig, amount: 40, expected_sent: 0 }, actor);
  assert.equal(r.ok, true, r.message);
  const d = await one(db, "select rate_snap, wage_idr from public.heart_deliveries where order_id=$1", [mig]);
  assert.deepEqual([Number(d.rate_snap), Number(d.wage_idr)], [0, 0]);

  // Order web biasa: kiriman melewati qty (data lama/legacy) → upah dipotong kumulatif ≤ qty.
  const web = await newOrder({ qty: 100 });
  await db.query(
    `insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status, rate_snap, wage_idr)
     values ($1,$2,'instant', now() - interval '2 minutes', current_date, 80, 'sent', 10000, 8000),
            ($1,$2,'instant', now() - interval '1 minute', current_date, 50, 'sent', 10000, 5000)`,
    [web, W1],
  );
  const h = await A.HEART_WORKER_ACTIONS.my_history(w, {});
  assert.equal(h.ok, true);
  const byOrder = (oid) => h.data.rows.filter((x) => x.order_id === oid).map((x) => x.wage_idr).sort((a, b) => a - b);
  assert.deepEqual(byOrder(mig), [0]);
  assert.deepEqual(byOrder(web), [2000, 8000]); // 50 heart, sisa ruang 20 → 5000 × 20/50

  const month = L.monthKeyWib(new Date());
  const det = await A.HEART_WORKER_ACTIONS.my_payroll_detail(w, { month });
  assert.equal(det.ok, true);
  const codes = det.data.orders.map((o) => o.order_code);
  assert.ok(!codes.includes("QC-1"), "order Migrated tidak muncul di rincian upah");
  const sumOrders = det.data.orders.reduce((s, o) => s + o.wage_idr, 0);
  assert.equal(sumOrders, det.data.summary.delivery, "Σ rincian per order = ringkasan payroll");
  assert.equal(det.data.orders.find((o) => o.order_code === `QC-${seq}`).wage_idr, 10000);
});

// Batch C 17/12 (C1): catatan penyesuaian di tab Upah worker tanpa nama worker lain; admin tetap asli.
test("C1 rincian upah Heart: nama worker lain di catatan disamarkan untuk worker, utuh untuk admin", { skip }, async () => {
  const w = await worker(W1);
  const month = L.monthKeyWib(new Date());
  await db.query(`insert into public.heart_payroll_adjustments (worker_id, month, kind, amount_idr, note) values ($1, $2, 'bonus', 1500, 'gantikan Sari 2 hari (Budi)')`, [W1, `${month}-01`]);
  const det = await A.HEART_WORKER_ACTIONS.my_payroll_detail(w, { month });
  const mine = det.data.adjustments.find((a) => a.amount_idr === 1500);
  assert.equal(mine.note, "gantikan Worker lain 2 hari (Budi)");
  assert.doesNotMatch(JSON.stringify(det.data.adjustments), /Sari/);
  const adm = await A.HEART_ADMIN_ACTIONS.heart_payroll_detail({ worker_id: W1, month }, admin);
  assert.equal(adm.data.adjustments.find((a) => a.amount_idr === 1500).note, "gantikan Sari 2 hari (Budi)");
});

// ═══ #6 koreksi dibukukan di bulan kiriman asli ═══════════════
test("#6 heart_adjust_delivery: bulan asli belum dibayar → koreksi di bulan asli; sudah dibayar → dibawa ke bulan berjalan", { skip }, async () => {
  const o = await newOrder({ qty: 100, type: "reguler", worker: W2 });
  let skyOff = 40;
  const ins = async (ago) =>
    (await one(db,
      `insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status, rate_snap, wage_idr)
       values ($1,$2,'reguler', now() - $3::interval, current_date - $4::int, 25, 'sent', 10000, 2500) returning id, delivered_at`, [o, W2, ago, skyOff++]));
  await db.query("update public.heart_orders set sent = 50 where order_id=$1", [o]);
  const d1 = await ins("40 days");
  const r1 = await one(db, "select public.heart_adjust_delivery($1, 20, 'Partial Received', null) r", [d1.id]);
  assert.equal(r1.r.ok, true);
  const a1 = await one(db, "select delivered_at, reason, amount, wage_idr from public.heart_deliveries where adjusts_id=$1", [d1.id]);
  assert.equal(new Date(a1.delivered_at).toISOString(), new Date(d1.delivered_at).toISOString());
  assert.equal(a1.reason, "Partial Received");
  assert.deepEqual([a1.amount, Number(a1.wage_idr)], [-5, -500]);

  // Bulan asal sudah dibayar → potongan dibawa ke bulan berjalan, dengan catatan.
  const d2 = await ins("40 days");
  const origMonth = L.monthKeyWib(new Date(d2.delivered_at));
  await db.query("insert into public.heart_payroll_adjustments (worker_id, month, kind, amount_idr, note) values ($1, $2, 'payment', 5000, 'tes')", [W2, `${origMonth}-01`]);
  const r2 = await one(db, "select public.heart_adjust_delivery($1, 15, 'Partial Received', null) r", [d2.id]);
  assert.equal(r2.r.ok, true);
  const a2 = await one(db, "select delivered_at, reason from public.heart_deliveries where adjusts_id=$1", [d2.id]);
  assert.equal(L.monthKeyWib(new Date(a2.delivered_at)), L.monthKeyWib(new Date()));
  assert.match(a2.reason, new RegExp(`dibawa dari ${origMonth}`));

  // payrollMonthly: bulan asal = 2500 − 500 + 2500 (koreksi kedua tidak masuk sini)
  const months = await A.computePayroll(W2);
  const orig = months.find((m) => m.monthKey === origMonth);
  assert.equal(orig.delivery, 2500 - 500 + 2500);
  const cur = months.find((m) => m.monthKey === L.monthKeyWib(new Date()));
  assert.equal(cur.delivery, -1000);
  assert.equal(L.totalOwed(months), Math.max(0, orig.balance + cur.balance));
});

test("#6 resign: saldo minus dipotong dari saldo positif, dilaporkan", () => {
  const s = L.resignSettlement([
    { monthKey: "2026-11", balance: 3000 },
    { monthKey: "2026-12", balance: -1000 },
    { monthKey: "2026-10", balance: 0 },
  ]);
  assert.deepEqual(s.balances, [{ month: "2026-11-01", balance: 2000 }]);
  assert.equal(s.total, 2000);
  assert.deepEqual(s.negative_months, [{ month: "2026-12", balance: -1000 }]);
  assert.equal(s.uncovered, 0);
  const s2 = L.resignSettlement([{ monthKey: "2026-11", balance: 500 }, { monthKey: "2026-12", balance: -1200 }]);
  assert.deepEqual([s2.balances, s2.total, s2.uncovered], [[], 0, 700]);
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  assert.match(src, /const settle = L\.resignSettlement\(months\);\n\s+const balances = settle\.balances;/);
});

// ═══ #7 split: jam deadline mulai ulang untuk worker baru ═════════
test("#7 split instant: assigned_at & deadline baru untuk worker baru; kiriman lama tetap", { skip }, async () => {
  const w1 = await worker(W1);
  const o = await newOrder({ qty: 100, assignedAgo: "10 days" });
  const r = await A.HEART_WORKER_ACTIONS.send_hearts(w1, { order_id: o, amount: 30, expected_sent: 0 }, actor);
  assert.equal(r.ok, true, r.message);
  const before = await one(db, "select late, rate_snap from public.heart_deliveries where order_id=$1", [o]);
  assert.equal(before.late, true); // 10 hari > deadline → telat untuk worker lama
  const s = await A.HEART_ADMIN_ACTIONS.heart_split({ order_id: o, worker_id: W2 }, admin);
  assert.equal(s.ok, true, s.message);
  const h = await one(db, "select worker_id, assigned_at, deadline_at from public.heart_orders where order_id=$1", [o]);
  assert.equal(h.worker_id, W2);
  assert.ok(Date.now() - new Date(h.assigned_at).getTime() < 60e3, "assigned_at = sekarang");
  assert.ok(new Date(h.deadline_at).getTime() > Date.now(), "deadline baru di masa depan");
  const r2 = await A.HEART_WORKER_ACTIONS.send_hearts(await worker(W2), { order_id: o, amount: 20, expected_sent: 30 }, { user_id: U(301), label: "worker:Sari" });
  assert.equal(r2.ok, true, r2.message);
  const nw = await one(db, "select late, rate_snap from public.heart_deliveries where order_id=$1 and worker_id=$2", [o, W2]);
  assert.deepEqual([nw.late, Number(nw.rate_snap)], [false, 10000], "worker baru tidak kena penalti jam lama");
  const after = await one(db, "select late, rate_snap from public.heart_deliveries where order_id=$1 and worker_id=$2", [o, W1]);
  assert.deepEqual([after.late, Number(after.rate_snap)], [before.late, Number(before.rate_snap)]);
  // unit: reguler split tidak reset bot, instant split reset jam
  const now = new Date("2026-12-12T03:00:00Z");
  assert.deepEqual(L.reassignPatch({ product_type: "special", queue_status: "running" }, "B", now, { split: true }), { worker_id: "B", assigned_at: now.toISOString() });
  assert.deepEqual(L.reassignPatch({ product_type: "reguler", queue_status: "running" }, "B", now, { split: true }), { worker_id: "B" });
});

// ═══ #1 refund_order (SQL) ═══════════════════════════════════
test("#1 refund_order: legacy_paypal/legacy_wise ditolak, QRIS tetap bisa", { skip }, async () => {
  const pg = new PGlite();
  await pg.exec(`
    create table public.orders (id uuid primary key, order_code text, status text, payment_method text, doku_channel text,
      total_idr numeric, admin_fee_idr numeric default 0, user_id uuid, refunded_at timestamptz, refund_mode text, refunded_by text, updated_at timestamptz);
    create function public.refund_fee_idr(p_order orders) returns bigint language sql immutable as $$ select 0::bigint $$;
    create function public.apply_wallet_tx(p_user_id uuid, p_tx_type text, p_amount_idr bigint, p_description text, p_related_order_id uuid, p_midtrans_order_id text)
      returns jsonb language sql as $$ select '{"balance": 1}'::jsonb $$;
  `);
  await pg.exec(fs.readFileSync(SQL_REFUND, "utf8"));
  let n = 0;
  // File SQL 14/12 ini sudah DIGANTIKAN migrasi web 2026121710_paypal_refund.sql (PayPal bisa
  // refund — dites di test/paypal-refund.test.js); di sini hanya dijaga yang tetap ditolak.
  for (const m of ["legacy_paypal", "legacy_wise", "wise"]) {
    const id = U(9900 + ++n);
    await pg.query("insert into public.orders (id, order_code, status, payment_method, total_idr) values ($1,$2,'done',$3,10000)", [id, `R-${n}`, m]);
    await assert.rejects(pg.query("select public.refund_order($1,'manual','tes')", [id]), /non-refundable/, m);
  }
  const id = U(9999);
  await pg.query("insert into public.orders (id, order_code, status, payment_method, total_idr) values ($1,'R-ok','done','qris_gopay',10000)", [id]);
  const r = (await pg.query("select public.refund_order($1,'manual','tes') r", [id])).rows[0].r;
  assert.equal(r.ok, true);
});
