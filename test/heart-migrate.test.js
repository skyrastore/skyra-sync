// Heart Tahap D — tes migrasi data lama (data sintetis, tanpa data pribadi).
// Bagian SQL memakai PGlite + migrasi 1301–1306 dari repo marketplace:
//   HEART_MIGRATION_DIR=/path/skyra-marketplace/supabase node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/heart/migrate.js";

const H_MASTER = ["Record ID", "Order Time", "Customer Name", "Contact", "Friends Code", "Product", "Order Type", "Qty", "Payment Status", "Worker", "Status", "Complaint Flag", "Source", "Notes", "Last Update", "Price IDR", "Price USD", "Rating", "Feedback", "Voucher Code", "Voucher Pct", "Voucher Disc IDR", "WorkerRateSnap"];
const H_LOG = ["Time", "Record ID", "Product", "Worker", "Bot", "Amount", "Status", "Claimed", "Rate"];
const H_IQ = ["Record ID", "Friends Code", "Qty Order", "Worker", "Status", "Amount Sent", "Start Time", "Completed Time"];
const H_RQ = ["Record ID", "Friends Code", "Qty Total", "Sent", "Daily Limit", "Last Delivery", "Status", "Worker", "Bot Added", "Bot Number", "Paused"];
const H_EQ = [...H_RQ, "Event Days", "Fulfill End"];

function snapshot() {
  return {
    MASTER_ORDERS: [
      H_MASTER,
      // instant selesai, telat (penalti)
      ["AAA-011026-0001", "01/10/2026 10:00:00", "Ana", "0812-1111-2222", "1111-2222-3333", "Heart Instant", "Web Order", "100", "Paid", "John", "Completed", "", "Web Form", "Pay:QRIS [RETURNING -0%]", "05/10/2026 10:00:00", "20000", "2", "5", "mantap", "", "", "", "14000"],
      // reguler berjalan, di-pause, reorder dari AAA
      ["BBB-021026-0002", "02/10/2026 09:00:00", "Budi", "+62 813 3333 4444", "AAAA-BBBB-CCCC", "Heart Reguler", "Web Order", "150", "Paid", "Sasa", "Running", "", "Web Form", "Pay:PayPal [REORDER:AAA-011026-0001] [RETURNING -1%] tolong cepat", "03/10/2026 16:00:00", "15000", "1", "", "", "", "", "", "7000"],
      // event berjalan
      ["CCC-031026-0003", "03/10/2026 09:00:00", "Cici", "@cici", "DDDD-EEEE-FFFF", "Heart Event", "Web Order", "7", "Paid", "John", "Running", "", "Web Form", "[END:2026-10-20 15:00]", "03/10/2026 16:00:00", "45000", "4", "", "", "", "", "", "4500"],
      // batal belum bayar
      ["DDD-041026-0004", "04/10/2026 09:00:00", "Dodi", "0815", "", "Heart Instant", "Web Order", "200", "Unpaid", "", "Cancelled", "", "Web Form", "Pay:QRIS", "05/10/2026 09:00:00", "38000", "4"],
      // refund penuh (bayar, dibatalkan)
      ["EEE-051026-0005", "05/10/2026 09:00:00", "Eka", "0816 5555 6666", "1234-5678-9ABC", "Heart Special", "Web Order", "400", "Paid", "", "Cancelled", "REFUND", "Web Form", "Pay:Wise", "06/10/2026 09:00:00", "100000", "8"],
      // order tipe Migrated (tidak dibayar ke worker), selesai, kontak kosong
      ["FFF-170326-0006", "17/03/2026 13:17:15", "Fani", "", "", "Heart Reguler", "Migrated", "150", "Paid", "John", "Completed", "PARTIAL_REFUND:25h=Rp2500", "Migrated", "[Migrated]", "17/03/2026 13:17:15", "15000", "1", "", "", "", "", "", ""],
      // menunggu bayar
      ["GGG-061026-0007", "06/10/2026 09:00:00", "Gita", "0817 7777 8888", "2222-3333-4444", "Heart Instant", "Web Order", "100", "Unpaid", "", "Waiting Payment", "", "Web Form", "", "06/10/2026 09:00:00", "20000", "2"],
    ],
    InstantQueue: [H_IQ, ["AAA-011026-0001", "1111-2222-3333", "100", "John", "Completed", "100", "01/10/2026 10:00:00", "05/10/2026 11:00"]],
    SpecialQueue: [H_IQ],
    RegulerQueue: [
      H_RQ,
      ["BBB-021026-0002", "AAAA-BBBB-CCCC", "150", "50", "25", "03/10/2026", "Running", "Sasa", "02/10/2026 10:00:00", "1-25", "1"],
      ["FFF-170326-0006", "", "150", "150", "25", "20/03/2026", "Done", "John", "17/03/2026 13:17:15", "1", ""],
    ],
    EventQueue: [H_EQ, ["CCC-031026-0003", "DDDD-EEEE-FFFF", "700", "100", "100", "03/10/2026", "Running", "John", "03/10/2026 10:00:00", "1", "", "7", "2026-10-20 15:00"]],
    DeliveryLogs_MASTER: [
      H_LOG,
      ["05/10/2026 11:00:00", "AAA-011026-0001", "Heart Instant", "John", "System", "100", "Delivered", "", "14000"], // telat → 12000
      ["02/10/2026 16:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "25", "Delivered", "", "7000"],
      ["03/10/2026 16:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "25", "Delivered", "", "7000"],
      ["03/10/2026 16:30:00", "CCC-031026-0003", "Heart Event", "John", "System", "100", "Delivered", "", "4500"],
      ["18/03/2026 16:00:00", "FFF-170326-0006", "Heart Reguler", "John", "System", "150", "Migrated - day 1", "", "0"],
      ["03/10/2026 17:00:00", "BBB-021026-0002", "Heart Reguler", "Sasa", "System", "-5", "Adjustment - Partial Received"],
      ["02/10/2026 12:00:00", "SYSTEM", "Worker Status", "John", "System", "0", "Holiday"],
      ["02/10/2026 12:30:00", "SYSTEM", "Worker Status", "John", "System", "0", "Running"],
      ["03/10/2026 18:00:00", "BBB-021026-0002", "Pause Toggle", "Sasa", "System", "0", "Paused (banwave)"],
      ["01/09/2026 10:00:00", "ZZZ-010926-9999", "Heart Reguler", "Cyha", "System", "25", "Delivered", "", "9000"], // yatim
    ],
    Workers: [["", "Worker Name", "Instant Limit", "Special Limit", "Reguler Limit", "Instant", "Special", "Reguler", "Status", "Telegram Chat ID", "Event Status"], ["", "John", "5", "2", "75", "Open", "Open", "Open", "Active", "", "Open"], ["", "Sasa", "5", "0", "75", "Close", "Close", "Open", "Active", "", "Open"]],
    WorkerRates: [["Worker", "Heart Instant", "Heart Special", "Heart Reguler"], ["John", "20000", "22000", "9200"], ["Sasa", "18000", "0", "9000"]],
    WorkerFinance: [["Date", "Worker", "Type", "Amount", "Notes"], ["10/10/2026 12:00:00", "John", "Bonus", "5000", "bonus"], ["31/10/2026 23:59:59", "John", "Payment", "-21500", "Auto-paid [2026-10] by Owner panel"]],
    Settings_safe: { "Resigned Names": "Cyha", "Worker John Status": "Running", "Heart Group John URL": "https://chat.whatsapp.com/ABC" },
  };
}

test("rencana migrasi: pemetaan, upah lama, yatim, offset", () => {
  const p = M.buildMigration(snapshot());
  const byRec = Object.fromEntries(p.heartOrders.map((h) => [h.legacy_record_id, h]));
  const ord = Object.fromEntries(p.orders.map((o) => [o.custom_data.legacy_record_id, o]));
  assert.equal(p.orders.length, 8); // 7 + 1 yatim
  assert.deepEqual([ord["AAA-011026-0001"].status, ord["BBB-021026-0002"].status, ord["DDD-041026-0004"].status, ord["GGG-061026-0007"].status], ["done", "fulfilling", "cancelled", "expired"]);
  assert.equal(byRec["BBB-021026-0002"].queue_status, "paused");
  assert.equal(byRec["BBB-021026-0002"].contact, "81333334444");
  assert.equal(byRec["BBB-021026-0002"].reorder_of, M.legacyUuid("AAA-011026-0001"));
  assert.equal(byRec["BBB-021026-0002"].returning_discount_pct, 1);
  assert.equal(ord["BBB-021026-0002"].payment_method, "legacy_paypal");
  // last_delivery_at = waktu kirim asli dari log (bukan "03/10/2026" 00:00)
  assert.equal(byRec["BBB-021026-0002"].last_delivery_at, "2026-10-03T09:00:00.000Z");
  assert.equal(byRec["CCC-031026-0003"].qty, 700);
  assert.equal(byRec["CCC-031026-0003"].event_days, 7);
  assert.equal(byRec["FFF-170326-0006"].source, "migrated");
  assert.equal(byRec["FFF-170326-0006"].refund_heart, 25);
  assert.equal(ord["FFF-170326-0006"].phone, "-"); // kontak kosong tetap lolos constraint
  assert.ok(ord["EEE-051026-0005"].refunded_at);
  // upah: AAA telat (deadline 3 hari dari start 01/10 10:00) → 14000−2000; Migrated tidak dibayar
  const w = Object.fromEntries(p.deliveries.map((d) => [d.legacy_status + d.order_id.slice(0, 4) + d.delivered_at, d]));
  const aaa = p.deliveries.find((d) => d.order_id === M.legacyUuid("AAA-011026-0001"));
  assert.deepEqual([aaa.rate_snap, aaa.late, aaa.wage_idr], [12000, true, 12000]);
  assert.equal(p.deliveries.find((d) => d.order_id === M.legacyUuid("FFF-170326-0006")).wage_idr, 0);
  assert.ok(w);
  // yatim → placeholder cancelled, kiriman tetap dibayar (Cyha 25 × 0 rate di log? rate 9000)
  const z = p.heartOrders.find((h) => h.legacy_record_id === "ZZZ-010926-9999");
  assert.equal(z.queue_status, "cancelled");
  assert.equal(p.deliveries.find((d) => d.order_id === z.order_id).wage_idr, 2250);
  // offset: BBB sent 50, kiriman 25+25 = 50 → 0 ; adjustment −5 di legacy log
  assert.equal(byRec["BBB-021026-0002"].legacy_raw.sent_offset, 0);
  assert.equal(p.legacyLogs.filter((l) => l.kind === "adjustment").length, 1);
  assert.equal(p.statusLog.length, 2);
  assert.equal(p.settings[0].key, "group_url:John");
  // payroll Oktober John: AAA 12000 + CCC 4500 + bonus 5000 = 21500, lunas
  const jOct = p.payrollMonths.find((m) => m.worker_name === "John" && m.month === "2026-10-01");
  assert.deepEqual([jOct.net_idr, jOct.paid_idr], [21500, 21500]);
  assert.equal(M.payrollParity(p).filter((x) => x.diff !== 0).length, 0);
  // rekonsiliasi terhadap sheet: semua 0
  for (const r of M.reconcile(snapshot(), p)) assert.equal(r.diff, 0, r.name);
  // deterministik
  assert.deepEqual(M.buildMigration(snapshot()).orders.map((o) => o.order_code), p.orders.map((o) => o.order_code));
  assert.match(p.orders[0].order_code, /^HRT-\d{8}-[0-9A-F]{6}$/);
});

test("gagal keras untuk nilai lama yang tidak dikenal", () => {
  const s1 = snapshot();
  s1.MASTER_ORDERS[1][10] = "Selesai?";
  assert.throws(() => M.buildMigration(s1), /Status order lama tidak dikenal/);
  const s2 = snapshot();
  s2.MASTER_ORDERS[1][5] = "Heart Mega";
  assert.throws(() => M.buildMigration(s2), /Produk lama tidak dikenal/);
  const s3 = snapshot();
  s3.RegulerQueue[1][6] = "Aneh";
  assert.throws(() => M.buildMigration(s3), /Status antrean lama tidak dikenal/);
  const s4 = snapshot();
  s4.WorkerFinance[1][2] = "Hadiah";
  assert.throws(() => M.buildMigration(s4), /tipe "Hadiah"/);
  const s5 = snapshot();
  s5.MASTER_ORDERS.push([...s5.MASTER_ORDERS[1]]);
  assert.throws(() => M.buildMigration(s5), /Record ID dobel/);
  assert.equal(M.parseWib("31/10/2026 23:59:59").toISOString(), "2026-10-31T16:59:59.000Z");
  assert.equal(M.parseWib("2026-12-18 15:00").toISOString(), "2026-12-18T08:00:00.000Z");
  assert.equal(M.parseWib("kemarin"), "invalid");
});

// ── SQL (PGlite) ──
const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(path.join(DIR, "migrations/2026121306_heart_data_migration.sql")) ? "PGlite/migrasi 1306 tidak tersedia" : false;

test("commit SQL: atomik, idempoten, verifikasi gagal → batal, guard setelah live", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  const ex = S.pgliteExec(db);
  const plan = M.buildMigration(snapshot());
  const r1 = await S.stageAndCommit(ex, plan, { currentMonth: "2026-12" });
  assert.equal(r1.ok, true);
  assert.equal(r1.actual.orders, 8);
  assert.equal(r1.actual.deliveries, plan.deliveries.length);
  const r2 = await S.stageAndCommit(ex, plan, { currentMonth: "2026-12" });
  assert.deepEqual(r2.actual, r1.actual); // idempoten
  // worker resign dibuat, aktif tetap; produk tertaut
  const w = (await db.query(`select name, status from public.heart_workers order by name`)).rows;
  assert.deepEqual(w.map((x) => `${x.name}:${x.status}`), ["Cyha:resigned", "John:active", "Sasa:active"]);
  const p = (await db.query(`select count(*)::int n from public.orders where product_id is not null`)).rows[0].n;
  assert.ok(p >= 5);
  // worker yang sudah dibuat admin sebelum migrasi tidak ditimpa
  await db.exec(`update public.heart_workers set limit_instant = 9, tg_chat_id = '-100' where name = 'John'`);
  await S.stageAndCommit(ex, plan, { currentMonth: "2026-12" });
  assert.equal((await db.query(`select limit_instant, tg_chat_id from public.heart_workers where name='John'`)).rows[0].tg_chat_id, "-100");
  // angka expected dirusak → RAISE → tidak ada perubahan
  const before = (await db.query(`select count(*)::int n from public.heart_deliveries`)).rows[0].n;
  await ex.rpc("heart_migrate_reset_stage");
  const payload = M.stagePayload(plan, { currentMonth: "2026-12" });
  payload.expected[0].deliveries_wage += 1000;
  for (const [kind, rows] of Object.entries(payload)) await ex.stage(kind, 0, rows);
  await assert.rejects(ex.rpc("heart_migrate_commit"), /verifikasi GAGAL/);
  assert.equal((await db.query(`select count(*)::int n from public.heart_deliveries`)).rows[0].n, before);
  // setelah ada kiriman live pada order lama → migrasi ulang ditolak
  const bbb = M.legacyUuid("BBB-021026-0002");
  await db.query(`update public.heart_orders set queue_status='running' where order_id=$1`, [bbb]);
  const sasa = (await db.query(`select id from public.heart_workers where name='Sasa'`)).rows[0].id;
  const rec = (await db.query(`select public.heart_record_delivery($1,$2,25,7000,false,'2026-10-04',null,null) r`, [bbb, sasa])).rows[0].r;
  assert.equal(rec.ok, true);
  await assert.rejects(S.stageAndCommit(ex, plan, { currentMonth: "2026-12" }), /kiriman LIVE/);
});

test("rollback 1306 bersih & migrasi bisa di-apply ulang", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121306_heart_data_migration_rollback.sql"), "utf8"));
  const gone = (await db.query(`select count(*)::int n from pg_proc where proname like 'heart_migrate%'`)).rows[0].n;
  assert.equal(gone, 0);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121306_heart_data_migration.sql"), "utf8"));
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121306_heart_data_migration.sql"), "utf8")); // idempoten
  assert.equal((await db.query(`select count(*)::int n from pg_proc where proname like 'heart_migrate%'`)).rows[0].n, 3);
  // service_role saja
  const acl = (await db.query(`select has_function_privilege('anon','public.heart_migrate_commit()','execute') a, has_function_privilege('authenticated','public.heart_migrate_commit()','execute') b`)).rows[0];
  assert.deepEqual([acl.a, acl.b], [false, false]);
});

// ── Tahap D2: tab Archive (header pendek, diisi trigger archiveOldData sistem lama) ──
const H_ARCH_ORD = ["Record", "Time", "Customer", "Contact", "Code", "Product", "Type", "Qty", "Payment", "Worker", "Status", "Complaint", "Source", "Notes", "Updated", "PriceIDR", "PriceUSD", "Rating", "Feedback", "Voucher Code", "Voucher Pct", "Voucher Disc IDR", "WorkerRateSnap"];
const H_ARCH_LOG = ["Time", "Record", "Product", "Worker", "Bot", "Amount", "Status", "Claimed", "Rate"];

/** Pindahkan order + lognya ke tab Archive (seperti archiveOldData), header pendek. */
function archived(recs) {
  const s = snapshot();
  const set = new Set(recs);
  s.Archive_Orders = [[...H_ARCH_ORD], ...s.MASTER_ORDERS.slice(1).filter((r) => set.has(r[0]))];
  s.MASTER_ORDERS = [s.MASTER_ORDERS[0], ...s.MASTER_ORDERS.slice(1).filter((r) => !set.has(r[0]))];
  s.Archive_Logs = [[...H_ARCH_LOG], ...s.DeliveryLogs_MASTER.slice(1).filter((r) => set.has(r[1]))];
  s.DeliveryLogs_MASTER = [s.DeliveryLogs_MASTER[0], ...s.DeliveryLogs_MASTER.slice(1).filter((r) => !set.has(r[1]))];
  return s;
}

test("Archive_Orders + Archive_Logs (header pendek) tertaut & hasil = sebelum diarsip", () => {
  const base = M.buildMigration(snapshot());
  const s = archived(["AAA-011026-0001", "FFF-170326-0006", "DDD-041026-0004"]);
  assert.equal(s.Archive_Logs.length - 1, 2);
  const p = M.buildMigration(s);
  const norm = (pl) => ({
    orders: pl.orders.map((o) => [o.order_code, o.status, o.total_idr, o.paid_at]).sort(),
    heart: pl.heartOrders.map((h) => [h.legacy_record_id, h.queue_status, h.sent, h.qty, h.worker_name, h.contact, h.reorder_of]).sort(),
    del: pl.deliveries.map((d) => [d.order_id, d.worker_name, d.amount, d.wage_idr, d.delivered_at]).sort(),
    payroll: pl.payrollMonths.map((m) => [m.worker_name, m.month, m.net_idr, m.paid_idr]).sort(),
  });
  assert.deepEqual(norm(p), norm(base));
  // kiriman arsip tertaut ke ordernya (bukan yatim) & tetap bergaji
  const aaa = p.deliveries.find((d) => d.order_id === M.legacyUuid("AAA-011026-0001"));
  assert.ok(aaa && aaa.legacy_key.startsWith("Archive_Logs:"));
  assert.equal(aaa.wage_idr, 12000);
  assert.equal(p.orders.filter((o) => o.custom_data.orphan).length, 1); // hanya ZZZ
  const rec = M.reconcile(s, p);
  for (const r of rec) assert.equal(r.diff, 0, r.name);
  assert.equal(rec.find((r) => r.name === "log Archive_Logs tertaut ke order").want, 2);
});

test("Archive: header berubah / Record kosong / log yatim bernominal → gagal keras", () => {
  const s1 = archived(["AAA-011026-0001"]);
  s1.Archive_Logs[0][1] = "Rec";
  assert.throws(() => M.buildMigration(s1), /Archive_Logs: kolom wajib tidak ditemukan \(Record ID\)/);
  const s2 = archived(["AAA-011026-0001"]);
  s2.Archive_Orders[0][8] = "Bayar";
  assert.throws(() => M.buildMigration(s2), /Archive_Orders: kolom wajib tidak ditemukan \(Payment Status\)/);
  const s3 = archived(["AAA-011026-0001"]);
  s3.Archive_Logs[1][1] = "";
  assert.throws(() => M.buildMigration(s3), /Archive_Logs baris 2: Record ID kosong/);
  // log bernominal untuk record yang tidak ada di MASTER/Archive & bukan kiriman bergaji
  const s4 = snapshot();
  s4.DeliveryLogs_MASTER.push(["04/10/2026 10:00:00", "XXX-041026-0000", "Heart Reguler", "Admin", "System", "-10", "Adjustment - manual"]);
  assert.throws(() => M.buildMigration(s4), /Log yatim bernominal/);
  // catatan admin nominal 0 untuk order terhapus → boleh, dicatat
  const s5 = snapshot();
  s5.DeliveryLogs_MASTER.push(["04/10/2026 10:00:00", "XXX-041026-0000", "Refund", "Admin", "", "0", "Refund approved"]);
  const p5 = M.buildMigration(s5);
  assert.equal(p5.unlinkedLogs.length, 1);
  assert.ok(p5.warnings.some((w) => /XXX-041026-0000/.test(w)));
  // log non-kiriman milik order yatim (punya placeholder) ikut tertaut
  const s6 = snapshot();
  s6.DeliveryLogs_MASTER.push(["02/09/2026 10:00:00", "ZZZ-010926-9999", "Reassign", "Admin", "", "0", "Reassigned: John → Cyha"]);
  const p6 = M.buildMigration(s6);
  assert.equal(p6.legacyLogs.find((l) => l.record_id === "ZZZ-010926-9999").order_id, M.legacyUuid("ZZZ-010926-9999"));
  for (const r of M.reconcile(s6, p6)) assert.equal(r.diff, 0, r.name);
});

test("rollback 1306 menolak bila ada data migrasi; hapus-data-migrasi hanya baris legacy", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  const ex = S.pgliteExec(db);
  const plan = M.buildMigration(archived(["AAA-011026-0001"]));
  assert.equal((await S.stageAndCommit(ex, plan, { currentMonth: "2026-12" })).ok, true);
  const rb = fs.readFileSync(path.join(DIR, "rollback/2026121306_heart_data_migration_rollback.sql"), "utf8");
  await assert.rejects(db.exec(rb), /rollback 1306 DITOLAK/);
  assert.equal((await db.query(`select count(*)::int n from pg_proc where proname like 'heart_migrate%'`)).rows[0].n, 3); // tidak ada yang terhapus
  const del = fs.readFileSync(path.join(DIR, "cutover/2026121902_heart_hapus_data_migrasi.sql"), "utf8");
  await db.exec(del);
  const act = (await db.query(`select public.heart_migrate_actual() a`)).rows[0].a;
  for (const k of ["orders", "heart_orders", "deliveries", "legacy_logs", "adjustments"]) assert.equal(Number(act[k]), 0, k);
  assert.equal((await db.query(`select count(*)::int n from public.heart_payroll_months where snapshot->>'source'='migrated'`)).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from public.heart_workers`)).rows[0].n, 3); // worker tidak disentuh
  assert.equal((await db.query(`select count(*)::int n from public.admin_audit_log where action='heart_hapus_data_migrasi'`)).rows[0].n, 1);
  // setelah data migrasi dihapus, rollback 1306 boleh jalan (tanpa paksa)
  await db.exec(rb);
  assert.equal((await db.query(`select count(*)::int n from pg_proc where proname like 'heart_migrate%'`)).rows[0].n, 0);
});

test("hapus-data-migrasi ditolak bila sudah ada kiriman LIVE; rollback paksa butuh flag eksplisit", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  const ex = S.pgliteExec(db);
  await S.stageAndCommit(ex, M.buildMigration(snapshot()), { currentMonth: "2026-12" });
  const bbb = M.legacyUuid("BBB-021026-0002");
  await db.query(`update public.heart_orders set queue_status='running' where order_id=$1`, [bbb]);
  const sasa = (await db.query(`select id from public.heart_workers where name='Sasa'`)).rows[0].id;
  assert.equal((await db.query(`select public.heart_record_delivery($1,$2,25,7000,false,'2026-10-04',null,null) r`, [bbb, sasa])).rows[0].r.ok, true);
  const before = (await db.query(`select count(*)::int n from public.heart_deliveries`)).rows[0].n;
  await assert.rejects(db.exec(fs.readFileSync(path.join(DIR, "cutover/2026121902_heart_hapus_data_migrasi.sql"), "utf8")), /kiriman LIVE/);
  await db.exec("rollback");
  assert.equal((await db.query(`select count(*)::int n from public.heart_deliveries`)).rows[0].n, before);
  await db.exec("set skyra.heart_rollback_force = 'YA'");
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121306_heart_data_migration_rollback.sql"), "utf8"));
  assert.equal((await db.query(`select count(*)::int n from information_schema.columns where table_name='heart_deliveries' and column_name='legacy_raw'`)).rows[0].n, 0);
});

// ── Keputusan owner 12/12 (migrate-decisions.js) ──
import { OWNER_DECISIONS } from "../src/heart/migrate-decisions.js";

function fixtureDecisions() {
  const base = M.buildMigration(snapshot());
  const oct = base.payrollMonths.find((m) => m.worker_name === "Sasa" && m.month === "2026-10-01");
  return {
    base,
    oct,
    d: {
      confirmedAt: "2026-12-12",
      payrollPaid: [{ worker: "Sasa", month: "2026-10", amount_idr: oct.net_idr }],
      confirmedSent: [{ record: "AAA-011026-0001", qty: 100, min_sent: 100, sent_equals_deliveries: true }],
      approvedOrphans: [{ record: "ZZZ-010926-9999", logs: 1 }],
    },
  };
}

test("keputusan owner: isi resmi 12/12 tercatat persis", () => {
  assert.deepEqual(OWNER_DECISIONS.payrollPaid, [
    { worker: "John", month: "2026-11", amount_idr: 3162197 },
    { worker: "Sasa", month: "2026-11", amount_idr: 791016 },
  ]);
  assert.deepEqual(OWNER_DECISIONS.confirmedSent, [{ record: "SOYA-121226-86C9", qty: 200, min_sent: 100, sent_equals_deliveries: true }]);
  assert.deepEqual(OWNER_DECISIONS.approvedOrphans, [{ record: "HIRA-240326-P9JH", logs: 13 }]);
});

test("keputusan owner: gaji ditandai lunas (paid_at null), sent dikonfirmasi, yatim disetujui", () => {
  const { base, oct, d } = fixtureDecisions();
  assert.ok(oct.net_idr > oct.paid_idr, "fixture: Oktober Sasa belum lunas");
  const p = M.buildMigration(snapshot(), { decisions: d });
  const m = p.payrollMonths.find((x) => x.worker_name === "Sasa" && x.month === "2026-10-01");
  assert.equal(m.paid_idr, m.net_idr);
  assert.equal(m.paid_at, null);
  assert.match(m.snapshot.owner_decision, /dikonfirmasi owner/);
  const adj = p.adjustments.filter((a) => a.legacy_key === "owner:payroll-paid:Sasa:2026-10");
  assert.equal(adj.length, 1);
  assert.equal(adj[0].kind, "payment");
  assert.equal(adj[0].amount_idr, oct.net_idr - oct.paid_idr);
  // upah/total tidak berubah, hanya status bayar
  assert.equal(p.payrollMonths.find((x) => x.worker_name === "Sasa" && x.month === "2026-10-01").net_idr, oct.net_idr);
  assert.ok(M.payrollParity(p).every((x) => x.diff === 0));
  assert.equal(M.reconcile(snapshot(), p).filter((r) => r.diff !== 0).length, 0);
  assert.equal(p.deliveries.length, base.deliveries.length);
  const h = Object.fromEntries(p.heartOrders.map((x) => [x.legacy_record_id, x]));
  assert.match(h["AAA-011026-0001"].legacy_raw.owner_decision, /terkirim 100 dari 100/);
  assert.match(h["ZZZ-010926-9999"].legacy_raw.owner_decision, /Placeholder batal disetujui/);
  // deterministik (idempoten)
  assert.deepEqual(M.buildMigration(snapshot(), { decisions: d }).adjustments, p.adjustments);
});

test("keputusan owner: data sumber tidak sesuai → gagal keras", () => {
  const { d } = fixtureDecisions();
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, approvedOrphans: [] } }), /yatim belum disetujui owner/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, approvedOrphans: [{ record: "ZZZ-010926-9999", logs: 13 }] } }), /log tertaut/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, confirmedSent: [{ ...d.confirmedSent[0], min_sent: 150 }] } }), /kurang dari 150/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, confirmedSent: [{ ...d.confirmedSent[0], qty: 200 }] } }), /qty = 100, dikonfirmasi 200/);
  // sent antrean ≠ Σkiriman (selisih/offset) → gagal keras
  const s9 = snapshot();
  s9.InstantQueue[1][5] = "90";
  assert.throws(() => M.buildMigration(s9, { decisions: { ...d, confirmedSent: [{ record: "AAA-011026-0001", sent_equals_deliveries: true }] } }), /sent 90 ≠ Σkiriman 100/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, confirmedSent: [{ record: "NOPE", sent: 1 }] } }), /tidak ada di snapshot/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, payrollPaid: [{ worker: "Sasa", month: "2026-10", amount_idr: 1 }] } }), /dikonfirmasi 1/);
  assert.throws(() => M.buildMigration(snapshot(), { decisions: { ...d, payrollPaid: [{ worker: "Sasa", month: "2026-01", amount_idr: 1 }] } }), /tidak ada/);
});

test("keputusan owner di DB: rekap & hitungan live sama-sama lunas", { skip }, async () => {
  const S = await import("../scripts/heart-migrate.mjs");
  const L = await import("../src/heart/logic.js");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
  const { d } = fixtureDecisions();
  const plan = M.buildMigration(snapshot(), { decisions: d });
  const r = await S.stageAndCommit(S.pgliteExec(db), plan, { currentMonth: "2026-12" });
  assert.equal(r.ok, true);
  const pm = (await db.query(`select m.net_idr, m.paid_idr, m.paid_at from public.heart_payroll_months m join public.heart_workers w on w.id=m.worker_id where w.name='Sasa' and m.month='2026-10-01'`)).rows[0];
  assert.equal(Number(pm.paid_idr), Number(pm.net_idr));
  assert.equal(pm.paid_at, null);
  const adj = (await db.query(`select a.month, a.kind, a.amount_idr from public.heart_payroll_adjustments a join public.heart_workers w on w.id=a.worker_id where w.name='Sasa'`)).rows;
  const dels = (await db.query(`select d.*, h.qty order_qty, h.source order_source from public.heart_deliveries d join public.heart_orders h on h.order_id=d.order_id join public.heart_workers w on w.id=d.worker_id where w.name='Sasa'`)).rows;
  const live = L.payrollMonthly(dels, adj.map((a) => ({ ...a, month: new Date(a.month).toISOString().slice(0, 10) }))).find((x) => x.monthKey === "2026-10");
  assert.equal(live.balance, 0);
  const again = await S.stageAndCommit(S.pgliteExec(db), plan, { currentMonth: "2026-12" });
  assert.deepEqual(again.actual, r.actual);
});
