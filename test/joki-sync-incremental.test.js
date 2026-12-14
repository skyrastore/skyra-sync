// Joki mode bayangan — sinkron inkremental (migrasi 2026121503) di PGlite + data SINTETIS.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/joki/migrate.js";
import { snapshot, FIXTURE_DECISIONS } from "./fixtures/joki-snapshot.js";

const DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(path.join(DIR, "migrations/2026121503_jsky_sync_incremental.sql")) ? "PGlite/migrasi jsky tidak tersedia" : false;
const Shm = await import("../src/joki/shadow.js");
const build = (s = snapshot()) => Shm.planFromSnapshot(s, { decisions: FIXTURE_DECISIONS });
const n = async (db, sql, p = []) => (await db.query(sql, p)).rows[0].n;

async function setup() {
  const S = await import("../scripts/joki-migrate.mjs");
  const Sh = await import("../src/joki/shadow.js");
  const db = await S.pgliteDb(DIR);
  const log = [];
  const raw = S.pgliteExec(db);
  const ex = {
    async rpc(fn, a = {}) {
      log.push({ fn, kind: a.p_kind, n: Array.isArray(a.p_rows) ? a.p_rows.length : Array.isArray(a.p_keys) ? a.p_keys.length : null });
      return raw.rpc(fn, a);
    },
  };
  return { S, Sh, db, ex, log };
}

test("inkremental: sinkron awal berbatch = commit penuh; kedua kali 0 tulis; ubah 1 baris → hanya baris itu", { skip }, async () => {
  const { S, Sh, db, ex, log } = await setup();
  const p = build();
  const small = { ...Sh.BATCH, orders: 3, jsky_orders: 3, proofs: 4, finance: 2 };
  const r1 = await Sh.incrementalSync(ex, p, { batch: small });
  assert.equal(r1.ok, true);
  for (const c of log.filter((x) => x.fn === "jsky_sync_upsert")) assert.ok(c.n <= (small[c.kind] || 200), `${c.kind} ${c.n}`);
  assert.ok(log.filter((x) => x.fn === "jsky_sync_upsert" && x.kind === "proofs").length >= 7, "foto dikirim berbatch");
  // hasil sama dengan commit penuh di DB terpisah
  const db2 = await S.pgliteDb(DIR);
  const c = await S.stageAndCommit(S.pgliteExec(db2), p);
  assert.deepEqual(r1.actual, c.actual);
  // order live lain + review pada order lama tidak tersentuh
  const aaa = M.legacyUuid("JK-AAA-011026-0001");
  await db.query(`insert into public.reviews (order_id, rating) values ($1, 5)`, [aaa]);
  await db.query(`insert into auth.users (id, email) values ('33333333-3333-4333-8333-333333333333','x@y.z')`);
  await db.query(`update public.orders set user_id='33333333-3333-4333-8333-333333333333' where id=$1`, [aaa]);
  log.length = 0;
  const r2 = await Sh.incrementalSync(ex, p, { batch: small });
  assert.equal(r2.writes, 0);
  assert.deepEqual(r2.actual, r1.actual);
  assert.equal(log.filter((x) => ["jsky_sync_delete", "jsky_sync_replace"].includes(x.fn) || (x.fn === "jsky_sync_upsert" && x.kind !== "workers")).length, 0);
  // worker upload foto baru di sheet lama + nama pembeli berubah → hanya baris itu
  const s3 = snapshot();
  s3.JOKI_PROOF.push(["14/10/2026 15:00:00", "JK-BBB-021026-0002", "Elia", "https://lh3.googleusercontent.com/d/NEW", "", "photo", "CR", "12"]);
  s3.JOKI_ORDERS[1][2] = "Ana Baru";
  const r3 = await Sh.incrementalSync(ex, build(s3), { batch: small });
  assert.deepEqual(r3.stats.upserted, { workers: 4, orders: 1, jsky_orders: 1, proofs: 1 });
  assert.equal(r3.actual.proofs, r1.actual.proofs + 1);
  assert.equal(await n(db, `select count(*)::int n from public.reviews`), 1);
  assert.equal((await db.query(`select o.user_id, j.customer_name from public.orders o join public.jsky_orders j on j.order_id=o.id where o.id=$1`, [aaa])).rows[0].user_id, "33333333-3333-4333-8333-333333333333");
  // pricelist berubah di sheet → produk ikut (is_available tetap false), tarif ikut
  const s4 = snapshot();
  s4.PriceList[1][2] = "11000";
  s4.WorkerRates[1][1] = "6500";
  const r4 = await Sh.incrementalSync(ex, build(s4), { batch: small });
  assert.deepEqual(r4.stats.replaced.sort(), ["products", "rates"]);
  assert.deepEqual((await db.query(`select price_idr::int p, is_available a from public.products where supplier_sku='joki-sky-1-day-cr-grey'`)).rows[0], { p: 11000, a: false });
  assert.equal((await db.query(`select rate_idr from public.jsky_rates where service='1 Day CR Grey'`)).rows[0].rate_idr, 6500);
});

test("inkremental: order & foto hilang dari sumber → hanya baris legacy terhapus; order live aman", { skip }, async () => {
  const { Sh, db, ex } = await setup();
  await Sh.incrementalSync(ex, build());
  await db.exec(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, supplier, phone)
    values ('22222222-2222-4222-8222-222222222222','SKY-LIVE-1','joki-sky','Joki Sky Service','Eden Run',5000,5000,5000,'joki-sky','0812')`);
  await db.exec(`insert into public.jsky_orders (order_id, product_label, login_method) values ('22222222-2222-4222-8222-222222222222','Eden Run','login')`);
  // order AAA (punya 7 foto + jadi sumber reorder BBB) dihapus di sheet lama beserta fotonya
  const s = snapshot();
  s.JOKI_ORDERS = s.JOKI_ORDERS.filter((r) => r[0] !== "JK-AAA-011026-0001");
  s.JOKI_PROOF = s.JOKI_PROOF.filter((r) => r[1] !== "JK-AAA-011026-0001");
  const p = build(s);
  const r = await Sh.incrementalSync(ex, p);
  assert.equal(r.ok, true);
  assert.equal(r.stats.deleted.jsky_orders, 1);
  assert.equal(r.stats.deleted.proofs, 7); // 7 foto AAA; foto lain yang bergeser baris hanya di-update (kunci isi stabil)
  assert.ok(r.stats.upserted.proofs > 0 && !r.stats.deleted.finance);
  assert.equal(r.actual.proofs, p.expected.proofs);
  assert.equal(await n(db, `select count(*)::int n from public.orders where order_code='SKY-LIVE-1'`), 1);
  assert.equal(await n(db, `select count(*)::int n from public.orders where id=$1`, [M.legacyUuid("JK-AAA-011026-0001")]), 0);
  assert.equal((await db.query(`select reorder_of from public.jsky_orders where legacy_record_id='JK-BBB-021026-0002'`)).rows[0].reorder_of, null);
  assert.equal((await Sh.incrementalSync(ex, p)).writes, 0);
});

test("inkremental: DB diubah di luar sinkron → ulang sekali dengan hash kosong; angka mustahil → gagal tanpa hapus massal", { skip }, async () => {
  const { Sh, db, ex } = await setup();
  const p = build();
  await Sh.incrementalSync(ex, p);
  await db.query(`update public.jsky_orders set worker_cost_snap = 0 where order_id=$1`, [M.legacyUuid("JK-BBB-021026-0002")]);
  const r = await Sh.incrementalSync(ex, p);
  assert.equal(r.retried, true);
  assert.equal(Number(r.actual.sum_worker_cost), p.expected.sum_worker_cost);
  const bad = build();
  bad.expected = { ...bad.expected, finance_abs_idr: bad.expected.finance_abs_idr + 1 };
  const before = await n(db, `select count(*)::int n from public.orders`);
  await assert.rejects(Sh.incrementalSync(ex, bad), /verifikasi GAGAL → finance_abs_idr/);
  assert.equal(await n(db, `select count(*)::int n from public.orders`), before);
});

test("inkremental: foto LIVE pada order lama → sinkron ditolak (sudah cutover)", { skip }, async () => {
  const { Sh, db, ex } = await setup();
  const p = build();
  await Sh.incrementalSync(ex, p);
  const elia = (await db.query(`select id from public.jsky_workers where name='Elia'`)).rows[0].id;
  await db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path) values ($1,$2,'CR',12,'joki-proof/x.jpg')`, [M.legacyUuid("JK-BBB-021026-0002"), elia]);
  await assert.rejects(Sh.incrementalSync(ex, p), /foto LIVE/);
});

test("inkremental: wajib rencana terverifikasi (planFromSnapshot) sebelum menulis", { skip }, async () => {
  const { Sh, db, ex, log } = await setup();
  const raw = M.buildMigration(snapshot(), { decisions: FIXTURE_DECISIONS });
  await assert.rejects(Sh.incrementalSync(ex, raw), /belum diverifikasi/);
  assert.equal(log.length, 0, "tidak ada RPC sama sekali");
  assert.equal(await n(db, `select count(*)::int n from public.orders`), 0);
  assert.equal(Sh.isVerifiedPlan(build()), true);
  // keputusan owner tidak cocok → gagal sebelum menulis
  assert.throws(() => Sh.planFromSnapshot(snapshot(), { decisions: null }), /butuh keputusan owner/);
});
