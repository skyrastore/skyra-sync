// Joki Tahap A — migrasi SQL 2026121501–03 di Postgres lokal (PGlite, in-memory), data SINTETIS.
//   JOKI_MIGRATION_DIR=/path/skyra-marketplace/supabase npm test   (default ../skyra-marketplace/supabase)
// Dilewati bila PGlite (devDependency) atau file migrasi tidak ada.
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
const plan = () => M.buildMigration(snapshot(), { decisions: FIXTURE_DECISIONS });
const n = async (db, sql, p = []) => (await db.query(sql, p)).rows[0].n;

test("skema 1501: RLS & hak akses, seed, constraint", { skip }, async () => {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  const tables = (await db.query(`select relname from pg_class where relname like 'jsky\\_%' and relkind='r' order by 1`)).rows.map((r) => r.relname);
  for (const t of ["jsky_workers", "jsky_worker_whitelist", "jsky_orders", "jsky_credentials", "jsky_credential_access", "jsky_proofs", "jsky_rates", "jsky_finance", "jsky_payroll_paid", "jsky_promo_rules", "jsky_blacklist", "jsky_settings", "jsky_sync_state", "jsky_migration_stage"]) assert.ok(tables.includes(t), t);
  assert.equal(await n(db, `select count(*)::int n from pg_class where relname like 'jsky\\_%' and relkind='r' and not relrowsecurity`), 0);
  assert.equal(await n(db, `select count(*)::int n from pg_policies where tablename like 'jsky\\_%'`), 0);
  assert.equal(await n(db, `select count(*)::int n from pg_class c where c.relname like 'jsky\\_%' and c.relkind='r' and (has_table_privilege('anon', c.oid, 'select,insert,update,delete') or has_table_privilege('authenticated', c.oid, 'select,insert,update,delete'))`), 0);
  for (const f of ["jsky_migrate_commit(boolean)", "jsky_migrate_actual()", "jsky_migrate_reset_stage()", "jsky_sync_upsert(text,jsonb)", "jsky_sync_delete(text,jsonb)", "jsky_sync_replace(text,jsonb,text)", "jsky_sync_guard()", "jsky_sync_state_get(text)", "jsky_sync_reset_state()"]) {
    const a = (await db.query(`select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b, has_function_privilege('service_role','public.${f}','execute') c`)).rows[0];
    assert.deepEqual([a.a, a.b, a.c], [false, false, true], f);
  }
  // seed
  const prod = (await db.query(`select count(*)::int n, count(*) filter (where is_available)::int a, count(distinct category)::int c, min(fulfill_mode) fm from public.products where supplier='joki-sky'`)).rows[0];
  assert.deepEqual([prod.n, prod.a, prod.c, prod.fm], [22, 0, 3, "manual"]);
  assert.deepEqual((await db.query(`select amount, unit from public.products where supplier_sku='joki-sky-1-month-cr-grey'`)).rows[0], { amount: 30, unit: "day" });
  assert.equal(await n(db, `select count(*)::int n from public.jsky_rates`), 22);
  assert.equal(await n(db, `select count(*)::int n from public.jsky_promo_rules where active`), 4);
  assert.deepEqual(Object.fromEntries((await db.query(`select key, value from public.jsky_settings where key in ('reset_hour_wib','rate_mode','worker_pct','auto_cancel_hours','inrush_deadline_hour')`)).rows.map((r) => [r.key, r.value])), { reset_hour_wib: "14", rate_mode: "perservice", worker_pct: "70", auto_cancel_hours: "24", inrush_deadline_hour: "11" });
  assert.equal(await n(db, `select count(*)::int n from public.jsky_settings where key ~* '(pin|token|secret|password)'`), 0);
  // game tidak diubah; migrasi bisa di-apply ulang (idempoten), seed tidak dobel
  assert.equal((await db.query(`select external_url from public.games where slug='joki-sky'`)).rows[0].external_url, "https://situs-lama.example");
  for (const f of S.JOKI_MIGRATIONS) await db.exec(fs.readFileSync(path.join(DIR, "migrations", f), "utf8"));
  assert.equal(await n(db, `select count(*)::int n from public.products where supplier='joki-sky'`), 22);
  // constraint: kredensial hanya ciphertext v1
  await db.exec(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, supplier, phone)
    values ('11111111-1111-4111-8111-111111111111','SKY-T1','joki-sky','Joki','x',1,1,1,'joki-sky','08')`);
  await db.exec(`insert into public.jsky_orders (order_id, product_label, login_method) values ('11111111-1111-4111-8111-111111111111','Eden Run','login')`);
  await assert.rejects(db.query(`insert into public.jsky_credentials (order_id, ciphertext) values ('11111111-1111-4111-8111-111111111111','email|||rahasia')`), /check/);
  await db.query(`insert into public.jsky_credentials (order_id, ciphertext, purge_after) values ('11111111-1111-4111-8111-111111111111','v1:AAAA', now())`);
  await assert.rejects(db.query(`update public.jsky_credentials set purged_at = now() where true`), /check/); // purge harus mengosongkan ciphertext
  await db.query(`update public.jsky_credentials set purged_at = now(), ciphertext = null where true`);
  await assert.rejects(db.query(`insert into public.jsky_orders (order_id, product_label, login_method) values ('11111111-1111-4111-8111-111111111111','x','telepati')`));
  // game hilang → seed gagal keras (tidak diam-diam kosong)
  const db2 = new PGlite();
  await db2.exec(S.PGLITE_STUB.replace(/insert into public\.games[^;]+;/, ""));
  await assert.rejects(db2.exec(fs.readFileSync(path.join(DIR, "migrations/2026121501_jsky_core.sql"), "utf8")), /game joki-sky tidak ada/);
});

test("commit 1502: atomik, idempoten, verifikasi gagal → batal, guard live/kredensial", { skip }, async () => {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  const ex = S.pgliteExec(db);
  const p = plan();
  const r1 = await S.stageAndCommit(ex, p);
  assert.equal(r1.ok, true);
  assert.deepEqual([r1.actual.orders, r1.actual.proofs, r1.actual.finance, r1.actual.running], [10, 27, 6, 2]);
  assert.equal(r1.actual.proof_slots_md5, p.expected.proof_slots_md5);
  const r2 = await S.stageAndCommit(ex, p);
  assert.deepEqual(r2.actual, r1.actual);
  assert.equal(await n(db, `select count(*)::int n from public.admin_audit_log where action='jsky_migrate_commit'`), 2);
  // worker: aktif + historis; kolom panel (tg/user) tidak ditimpa
  assert.deepEqual((await db.query(`select name, status from public.jsky_workers order by name`)).rows.map((r) => `${r.name}:${r.status}`), ["Arta:active", "Bayu:active", "Ciel:resigned", "Elia:active"]);
  await db.exec(`update public.jsky_workers set tg_chat_id='-999', wa_group_url='https://chat.whatsapp.com/x' where name='Bayu'`);
  await S.stageAndCommit(ex, p);
  assert.deepEqual((await db.query(`select tg_chat_id, wa_group_url from public.jsky_workers where name='Bayu'`)).rows[0], { tg_chat_id: "-999", wa_group_url: "https://chat.whatsapp.com/x" });
  // order tertaut produk & split worker
  assert.equal(await n(db, `select count(*)::int n from public.orders o join public.products p on p.id=o.product_id where o.supplier='joki-sky'`), 5);
  assert.equal((await db.query(`select w.name from public.jsky_orders j join public.jsky_workers w on w.id=j.split_worker_id where j.legacy_record_id='JK-III-091026-0009'`)).rows[0].name, "Elia");
  assert.equal((await db.query(`select reorder_of from public.jsky_orders where legacy_record_id='JK-BBB-021026-0002'`)).rows[0].reorder_of, M.legacyUuid("JK-AAA-011026-0001"));
  // payroll & slot dibaca dari DB = fungsi lama
  const post = await S.postChecks(db, snapshot(), p);
  for (const c of post.checks) if (!/22 layanan|tertaut/.test(c.name)) assert.ok(c.ok, `${c.name}: ${c.detail}`);
  // pola kredensial di teks tersimpan → postChecks gagal keras
  await db.query(`update public.jsky_orders set customer_note = 'login gmail ana@gmail.com pw Rahasia99' where legacy_record_id = 'JK-AAA-011026-0001'`);
  const leak = (await S.postChecks(db, snapshot(), p)).checks.find((c) => /pola kredensial/.test(c.name));
  assert.equal(leak.ok, false);
  assert.match(leak.detail, /jsky_orders:JK-AAA-011026-0001\.customer_note/);
  assert.doesNotMatch(leak.detail, /Rahasia99/);
  await db.query(`update public.jsky_finance set note = 'pw: abc123' where legacy_key = 'JokiFinance:2'`);
  assert.match((await S.postChecks(db, snapshot(), p)).checks.find((c) => /pola kredensial/.test(c.name)).detail, /jsky_finance:JokiFinance:2\.note/);
  await S.stageAndCommit(ex, p); // commit ulang memulihkan teks yang sudah diredaksi
  assert.ok((await S.postChecks(db, snapshot(), p)).checks.find((c) => /pola kredensial/.test(c.name)).ok);
  // baris lain yang merujuk order lama → commit penuh ditolak (pakai jalur inkremental), tidak ada yang berubah
  const aaa = M.legacyUuid("JK-AAA-011026-0001");
  for (const [sql, re] of [
    [`insert into public.reviews (order_id, rating) values ('${aaa}', 5)`, /reviews\.order_id merujuk order Joki lama/],
    [`insert into public.order_cost_ledger (order_id, cost) values ('${aaa}', 1)`, /order_cost_ledger/],
    [`insert into public.wallet_tx (related_order_id, amount) values ('${aaa}', 1)`, /wallet_tx/],
    [`insert into public.vouchers_claimed (used_order_id) values ('${aaa}')`, /vouchers_claimed/],
    [`insert into public.admin_audit_log (admin_label, source, action, order_id) values ('x','panel','view','${aaa}')`, /admin_audit_log/],
    [`insert into auth.users (id, email) values ('44444444-4444-4444-8444-444444444444','b@c.d'); update public.orders set user_id='44444444-4444-4444-8444-444444444444' where id='${aaa}'`, /tertaut ke akun pembeli/],
  ]) {
    await db.exec(sql);
    await assert.rejects(S.stageAndCommit(ex, p), (e) => re.test(e.message) && /sinkron inkremental/.test(e.message), String(re));
    await db.exec(`delete from public.reviews where true; delete from public.order_cost_ledger where true; delete from public.wallet_tx where true;
      delete from public.vouchers_claimed where true; delete from public.admin_audit_log where order_id is not null; update public.orders set user_id = null where true;`);
  }
  assert.equal((await S.stageAndCommit(ex, p)).ok, true);
  // angka expected dirusak → RAISE → tidak ada perubahan
  const before = await n(db, `select count(*)::int n from public.jsky_proofs`);
  await ex.rpc("jsky_migrate_reset_stage");
  const pl = M.stagePayload(p);
  pl.expected[0].sum_worker_cost += 1000;
  for (const k of ["workers", "orders", "jsky_orders", "proofs", "finance", "expected"]) await ex.stage(k, 0, pl[k]);
  const bad = await ex.rpc("jsky_migrate_commit", { p_quiet: true });
  assert.match(bad.error.message, /verifikasi GAGAL → sum_worker_cost/);
  assert.equal(await n(db, `select count(*)::int n from public.jsky_proofs`), before);
  // slot per order berbeda (md5) juga terdeteksi
  const pl2 = M.stagePayload(p);
  pl2.expected[0].proof_slots_md5 = "x";
  await ex.rpc("jsky_migrate_reset_stage");
  for (const k of ["workers", "orders", "jsky_orders", "proofs", "finance", "expected"]) await ex.stage(k, 0, pl2[k]);
  assert.match((await ex.rpc("jsky_migrate_commit")).error.message, /slot foto per order berbeda/);
  // kredensial tersimpan untuk order lama → commit penuh ditolak (sinkron inkremental tetap boleh)
  await db.query(`insert into public.jsky_credentials (order_id, ciphertext) values ($1, 'v1:AAAA')`, [M.legacyUuid("JK-BBB-021026-0002")]);
  await assert.rejects(S.stageAndCommit(ex, p), /kredensial terenkripsi/);
  await db.exec(`delete from public.jsky_credentials where true`);
  // foto LIVE pada order lama → ditolak (sudah cutover)
  const elia = (await db.query(`select id from public.jsky_workers where name='Elia'`)).rows[0].id;
  await db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path) values ($1,$2,'CR',12,'joki-proof/x.jpg')`, [M.legacyUuid("JK-BBB-021026-0002"), elia]);
  await assert.rejects(S.stageAndCommit(ex, p), /foto LIVE/);
  // slot live unik (order × layanan × bonus × hari)
  await assert.rejects(db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path) values ($1,$2,'CR',12,'joki-proof/y.jpg')`, [M.legacyUuid("JK-BBB-021026-0002"), elia]), /duplicate key/);
});

test("rollback 1503 → 1502 → 1501 bersih; 1501 menolak bila ada data kecuali dipaksa", { skip }, async () => {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await S.stageAndCommit(S.pgliteExec(db), plan());
  const rb = (f) => fs.readFileSync(path.join(DIR, "rollback", f), "utf8");
  await db.exec(rb("2026121503_jsky_sync_incremental_rollback.sql"));
  await db.exec(rb("2026121502_jsky_data_migration_rollback.sql"));
  assert.equal(await n(db, `select count(*)::int n from pg_proc where proname like 'jsky\\_sync%' or proname like 'jsky\\_migrate%'`), 0);
  await assert.rejects(db.exec(rb("2026121501_jsky_core_rollback.sql")), /DITOLAK/);
  await db.exec("rollback");
  await db.exec(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, supplier, phone)
    values ('22222222-2222-4222-8222-222222222222','HRT-LAIN','heart-sky-service','Heart','x',1,1,1,'heart','08')`);
  await db.exec("set skyra.jsky_rollback_force = 'YA'");
  await db.exec(rb("2026121501_jsky_core_rollback.sql"));
  assert.equal(await n(db, `select count(*)::int n from pg_class where relname like 'jsky\\_%'`), 0);
  assert.equal(await n(db, `select count(*)::int n from public.orders where supplier='joki-sky'`), 0);
  assert.equal(await n(db, `select count(*)::int n from public.products where supplier='joki-sky'`), 0);
  assert.equal(await n(db, `select count(*)::int n from public.orders where order_code='HRT-LAIN'`), 1); // order lain tidak tersentuh
  for (const f of S.JOKI_MIGRATIONS) await db.exec(fs.readFileSync(path.join(DIR, "migrations", f), "utf8"));
  assert.equal(await n(db, `select count(*)::int n from public.products where supplier='joki-sky'`), 22);
});
