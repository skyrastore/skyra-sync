// Sinkron inkremental mode bayangan (migrasi 2026121309) — PGlite + data sintetis.
//   HEART_MIGRATION_DIR=/path/skyra-marketplace/supabase npm test
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/heart/migrate.js";
import { snapshot } from "./fixtures/heart-snapshot.js";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(path.join(DIR, "migrations/2026121309_heart_sync_incremental.sql")) ? "PGlite/migrasi 1309 tidak tersedia" : false;

function adapter(db, log) {
  return {
    async rpc(fn, args = {}) {
      try {
        const keys = Object.keys(args);
        const vals = keys.map((k) => (args[k] && typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
        log?.push({ fn, kind: args.p_kind, n: Array.isArray(args.p_rows) ? args.p_rows.length : Array.isArray(args.p_keys) ? args.p_keys.length : null });
        const r = await db.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`, vals);
        return { data: r.rows[0]?.r ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: e.message } };
      }
    },
  };
}

async function setup() {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  // tabel web utama yang merujuk orders (bentuk minimal, FK sama dengan prod)
  await db.exec(`
    create table public.reviews (id bigserial primary key, order_id uuid references public.orders(id) on delete cascade, rating int);
    create table public.order_cost_ledger (id bigserial primary key, order_id uuid references public.orders(id) on delete cascade, cost numeric);
    create table public.wallet_tx (id bigserial primary key, related_order_id uuid references public.orders(id) on delete set null, amount numeric);
    create table public.vouchers_claimed (id bigserial primary key, used_order_id uuid references public.orders(id) on delete set null);
  `);
  const Sh = await import("../src/heart/shadow.js");
  return { db, Sh };
}
const count = async (db, sql) => (await db.query(sql)).rows[0].n;

test("inkremental: sinkron awal lewat batch, kedua kali 0 tulis, data lain tidak tersentuh", { skip }, async () => {
  const { db, Sh } = await setup();
  const log = [];
  const ex = adapter(db, log);
  const plan = M.buildMigration(snapshot());
  const small = { ...Sh.BATCH, orders: 3, heart_orders: 3, deliveries: 2, legacy_logs: 2, adjustments: 2 };

  const r1 = await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12", batch: small });
  assert.equal(r1.ok, true);
  assert.equal(r1.actual.orders, plan.orders.length);
  assert.equal(r1.actual.deliveries, plan.deliveries.length);
  // tiap batch ≤ ukuran batch (tidak ada RPC raksasa)
  for (const c of log.filter((x) => x.fn === "heart_sync_upsert")) assert.ok(c.n <= (small[c.kind] || 200), `${c.kind} ${c.n}`);
  assert.ok(log.filter((x) => x.fn === "heart_sync_upsert" && x.kind === "orders").length >= 3, "order dikirim berbatch");

  // data web utama yang merujuk order Heart
  const aaa = M.legacyUuid("AAA-011026-0001");
  await db.query(`insert into public.reviews (order_id, rating) values ($1, 5)`, [aaa]);
  await db.query(`insert into public.order_cost_ledger (order_id, cost) values ($1, 1)`, [aaa]);
  await db.query(`insert into public.wallet_tx (related_order_id, amount) values ($1, 100)`, [aaa]);
  await db.query(`insert into public.vouchers_claimed (used_order_id) values ($1)`, [aaa]);
  await db.query(`insert into auth.users (id, email) values ('11111111-1111-4111-8111-111111111111','x@y.z')`);
  await db.query(`update public.orders set user_id = '11111111-1111-4111-8111-111111111111' where id = $1`, [aaa]);
  await db.query(`update public.heart_orders set verify_fail = 3 where order_id = $1`, [aaa]);

  log.length = 0;
  const r2 = await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12", batch: small });
  assert.equal(r2.writes, 0, "tanpa perubahan = 0 tulis");
  assert.deepEqual(r2.actual, r1.actual);
  assert.equal(log.filter((x) => x.fn === "heart_sync_upsert" && x.kind !== "workers").length, 0);
  assert.equal(log.filter((x) => x.fn === "heart_sync_delete" || x.fn === "heart_sync_replace").length, 0);

  // ubah satu baris sumber (nama pembeli AAA) → hanya baris itu
  const s2 = snapshot();
  s2.MASTER_ORDERS[1][2] = "Ana Baru";
  const r3 = await Sh.incrementalSync(ex, M.buildMigration(s2), { currentMonth: "2026-12", batch: small });
  assert.equal(r3.ok, true);
  assert.ok(r3.writes >= 1 && r3.writes <= 2, `writes=${r3.writes}`);
  assert.deepEqual(Object.keys(r3.stats.upserted).filter((k) => k !== "workers").sort(), ["heart_orders", "orders"].filter((k) => r3.stats.upserted[k]).sort());
  // reviews/ledger tidak ter-cascade, wallet/voucher tidak ter-null, user_id & verify_fail tetap
  assert.equal(await count(db, `select count(*)::int n from public.reviews`), 1);
  assert.equal(await count(db, `select count(*)::int n from public.order_cost_ledger`), 1);
  assert.equal(await count(db, `select count(*)::int n from public.wallet_tx where related_order_id is not null`), 1);
  assert.equal(await count(db, `select count(*)::int n from public.vouchers_claimed where used_order_id is not null`), 1);
  const o = (await db.query(`select o.user_id, h.customer_name from public.orders o join public.heart_orders h on h.order_id = o.id where o.id = $1`, [aaa])).rows[0];
  assert.equal(o.user_id, "11111111-1111-4111-8111-111111111111");
  assert.equal(o.customer_name, "Ana Baru");
  assert.equal((await db.query(`select verify_fail from public.heart_orders where order_id = $1`, [aaa])).rows[0].verify_fail, 3);
});

test("inkremental: baris hilang dari sumber → hanya baris legacy terhapus; order live aman", { skip }, async () => {
  const { db, Sh } = await setup();
  const ex = adapter(db);
  await Sh.incrementalSync(ex, M.buildMigration(snapshot()), { currentMonth: "2026-12" });
  // order live (bukan legacy) dengan game yang sama tidak boleh tersentuh
  await db.exec(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, supplier, phone)
    values ('22222222-2222-4222-8222-222222222222','SKY-LIVE-1','heart-sky-service','Heart Sky Service','Instant 100 Heart',20000,20000,20000,'heart','0812')`);
  await db.exec(`insert into public.heart_orders (order_id, product_type, qty) values ('22222222-2222-4222-8222-222222222222','instant',100)`);

  // GGG (menunggu bayar, tanpa kiriman) dihapus di sistem lama; satu log BBB juga hilang
  const s = snapshot();
  s.MASTER_ORDERS = s.MASTER_ORDERS.filter((r) => r[0] !== "GGG-061026-0007");
  const plan = M.buildMigration(s);
  const r = await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" });
  assert.equal(r.ok, true);
  assert.equal(r.stats.deleted.heart_orders, 1);
  assert.equal(await count(db, `select count(*)::int n from public.orders where order_code = 'SKY-LIVE-1'`), 1);
  assert.equal(await count(db, `select count(*)::int n from public.orders where id = '${M.legacyUuid("GGG-061026-0007")}'`), 0);
  assert.equal(r.actual.orders, plan.orders.length);
  // sinkron ulang tetap 0 tulis
  assert.equal((await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" })).writes, 0);
});

test("inkremental: angka tidak cocok → ulang sekali dengan hash dikosongkan; data diubah di luar sinkron diperbaiki", { skip }, async () => {
  const { db, Sh } = await setup();
  const ex = adapter(db);
  const plan = M.buildMigration(snapshot());
  await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" });
  // seseorang mengubah DB langsung (hash masih menganggap sama)
  await db.query(`update public.heart_orders set sent = 0 where order_id = $1`, [M.legacyUuid("BBB-021026-0002")]);
  const r = await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" });
  assert.equal(r.ok, true);
  assert.equal(r.retried, true);
  assert.equal(r.actual.sum_sent, plan.expected.sum_sent);
  // expected yang mustahil → gagal (tanpa hapus massal)
  const bad = { ...plan, expected: { ...plan.expected, deliveries_wage: plan.expected.deliveries_wage + 9999 } };
  const before = await count(db, `select count(*)::int n from public.orders`);
  await assert.rejects(Sh.incrementalSync(ex, bad, { currentMonth: "2026-12" }), /verifikasi GAGAL/);
  assert.equal(await count(db, `select count(*)::int n from public.orders`), before);
});

test("inkremental: setelah ada kiriman live → ditolak (cutover)", { skip }, async () => {
  const { db, Sh } = await setup();
  const ex = adapter(db);
  const plan = M.buildMigration(snapshot());
  await Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" });
  const bbb = M.legacyUuid("BBB-021026-0002");
  await db.query(`update public.heart_orders set queue_status='running' where order_id=$1`, [bbb]);
  const sasa = (await db.query(`select id from public.heart_workers where name='Sasa'`)).rows[0].id;
  await db.query(`select public.heart_record_delivery($1,$2,25,7000,false,'2026-10-04',null,null)`, [bbb, sasa]);
  await assert.rejects(Sh.incrementalSync(ex, plan, { currentMonth: "2026-12" }), /kiriman LIVE/);
});

test("migrasi 1309: fungsi hanya service_role; rollback bersih", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  for (const f of ["heart_sync_upsert(text,jsonb)", "heart_sync_delete(text,jsonb)", "heart_sync_replace(text,jsonb,text)", "heart_sync_guard()", "heart_sync_state_get(text)", "heart_sync_reset_state()"]) {
    const a = (await db.query(`select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b`)).rows[0];
    assert.deepEqual([a.a, a.b], [false, false], f);
  }
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121309_heart_sync_incremental.sql"), "utf8"));
  assert.equal(await count(db, `select count(*)::int n from pg_proc where proname like 'heart_sync%'`), 0);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121309_heart_sync_incremental.sql"), "utf8"));
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121309_heart_sync_incremental.sql"), "utf8")); // idempoten
});
