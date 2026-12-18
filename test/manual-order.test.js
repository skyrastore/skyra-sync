// Order manual (panel) — fee, validasi, dedup impor, keluar dari alur bayar web, tanpa notif HP.
// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [], admin_audit_log: [], admin_push_subscriptions: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });

const fetchCalls = [];
process.env.APPS_SCRIPT_URL = "https://script.test/exec";
process.env.APPS_SCRIPT_SECRET = "test-secret";
process.env.IPAYMU_ENV = "production"; // ORDER WEB push aktif → order manual tetap tidak boleh ke sana
globalThis.fetch = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : {};
  fetchCalls.push(body.action || String(url));
  return { ok: true, status: 200, json: async () => ({ success: true, action: "inserted", row: 141 }) };
};

const M = await import("../src/manual-order.js");
const { pushOrderToSheet, shouldPushOrderToSheet } = await import("../src/sheet-sync.js");
const { pushPaidOnce } = await import("../src/admin-push.js");

const CATALOG = [
  { label: "SKY GIFT | Cozy Hermit Boots", harga: 145000, harga_vip: 140000, need_gifter: true },
  { label: "Netflix | Monthly Semi Private", harga: 40000, harga_vip: 0, need_gifter: false },
  { label: "ROBLOX LOGIN | 80 Robux", harga: 16000, harga_vip: 15500, need_gifter: false },
];
const NOW = new Date("2026-12-13T05:00:00Z");

test("fee: aturan kolom BAYAR", () => {
  assert.equal(M.receivedIdr("QRIS", 100000), 100000, "≤100rb tanpa potongan");
  assert.equal(M.receivedIdr("QRIS", 100001), Math.round(100001 * 0.993));
  assert.equal(M.receivedIdr("QRIS", 435000), 431955);
  assert.equal(M.receivedIdr("GOPAY POT 1K", 50000), 49000);
  assert.equal(M.receivedIdr("PAYPAL", 9.5), 161500);
  assert.equal(M.receivedIdr("QRIS DANA", 250000), 250000);
  assert.equal(M.receivedIdr("BCA", 250000), 250000);
  assert.equal(M.receivedIdr("GOPAY NON POT", 250000), 250000);
  assert.throws(() => M.receivedIdr("OVO", 1000), /Metode/);
  assert.throws(() => M.receivedIdr("BCA", 0), /Nominal/);
});

test("validasi: produk, nama, gifter, berteman", () => {
  const base = { label: "Netflix | Monthly Semi Private", nama: "zizi", metode: "BCA", nominal: 40000 };
  assert.throws(() => M.buildManualOrder({ ...base, label: "X | Y" }, CATALOG, NOW), /etalase/);
  assert.throws(() => M.buildManualOrder({ ...base, nama: " " }, CATALOG, NOW), /Nama/);
  assert.throws(() => M.buildManualOrder({ ...base, gifter: "SELRA" }, CATALOG, NOW), /Gifter hanya/);
  const g = { ...base, label: "SKY GIFT | Cozy Hermit Boots" };
  assert.throws(() => M.buildManualOrder(g, CATALOG, NOW), /gifter/i);
  assert.throws(() => M.buildManualOrder({ ...g, gifter: "SELRA" }, CATALOG, NOW), /berteman/);
  const ok = M.buildManualOrder({ ...g, gifter: "SELRA", friend: "belum", vip: true, qty: 2, friend_code: "ABCD" }, CATALOG, NOW);
  assert.equal(ok.product_price_idr, 140000, "harga VIP");
  assert.equal(ok.total_idr, 280000);
  assert.equal(ok.game_slug, "sky-via-gift");
  assert.equal(ok.custom_data.gifter_code, "SELRA");
  assert.equal(ok.scheduled_send_at, new Date(NOW.getTime() + 72 * 3600e3).toISOString());
  const sudah = M.buildManualOrder({ ...g, gifter: "SELRA", friend: "sudah" }, CATALOG, NOW);
  assert.equal(sudah.custom_data.friend_preselected, true);
  assert.equal(sudah.friend_added_at, null);
});

test("order manual keluar dari alur bayar web: paid + sudah 'dikabari', tanpa modal", () => {
  const o = M.buildManualOrder({ label: "ROBLOX LOGIN | 80 Robux", nama: "levi", metode: "QRIS", nominal: 16000 }, CATALOG, NOW);
  assert.equal(o.order_source, "manual");
  assert.equal(o.status, "paid", "tidak pernah pending_payment → expirer & kode unik GoPay tidak menyentuh");
  assert.equal(o.supplier, "manual");
  assert.equal(o.payment_method, "manual", "bukan qris_gopay → pencocokan mutasi GoPay tidak menyentuh");
  assert.ok(o.tg_paid_notified_at, "poller melewati supplier manual yang sudah dikabari");
  assert.ok(o.admin_push_sent_at, "klaim Web Push sudah terpakai");
  assert.equal(o.manual_ref, o.order_code);
  assert.match(o.order_code, /^MN-261213-120000-[A-Z2-9]{4}$/);
  assert.doesNotMatch(JSON.stringify(o), /modal|laba|cost/i);
  assert.doesNotMatch(JSON.stringify(o), /XBOX|ITUNES|NINTENDO/);
});

test("manual_create: simpan, tulis ORDER BY MANUAL, tanpa ORDER WEB & tanpa notif HP", async () => {
  db.tables.orders.length = 0;
  fetchCalls.length = 0;
  const r = await M.handleManual(
    "manual_create",
    { label: "Netflix | Monthly Semi Private", nama: "zizi", metode: "QRIS", nominal: 40000, invoice: "INV1" },
    { user_id: null, label: "test" },
    { fetchManualSheet: async () => ({ success: true, catalog: CATALOG, gifters: [{ name: "SELRA", sisa_usd: 50 }] }), awaitSheet: true },
  );
  assert.equal(r.ok, true, r.message);
  assert.equal(db.tables.orders.length, 1);
  const saved = db.tables.orders[0];
  assert.equal(saved.manual_meta.received_idr, 40000);
  assert.deepEqual(fetchCalls, ["manual_order_upsert"], "hanya ORDER BY MANUAL, bukan upsert_order");
  // Jalur web yang memanggil pushOrderToSheet (mark_done dll.) → dialihkan.
  fetchCalls.length = 0;
  assert.equal(shouldPushOrderToSheet(saved), false);
  await pushOrderToSheet({ id: saved.id });
  assert.deepEqual(fetchCalls, ["manual_order_upsert"]);
  // Notif HP: tidak pernah.
  const p = await pushPaidOnce({ ...saved, admin_push_sent_at: null }, { force: true });
  assert.equal(p.skipped, "manual");
});

test("payload sheet: status mapping & kolom yang boleh ditulis saja", () => {
  const o = { order_code: "MN-1", manual_ref: "MN-1", status: "done", qty: 1, product_price_idr: 40000, game_name: "Netflix", product_name: "Monthly", custom_data: { buyer_name: "zizi" }, manual_meta: { label: "Netflix | Monthly Semi Private", vip: false, received_idr: 40000 } };
  const p = M.toSheetPayload(o);
  assert.equal(p.status, "DONE");
  assert.equal(p.nama, "ZIZI");
  assert.equal(p.id_order, "MN-1");
  assert.deepEqual(Object.keys(p).sort(), ["catatan", "diterima", "friend", "gifter", "harga_kunci", "id_order", "invoice", "nama", "produk", "qty", "status", "tanggal", "vip"]);
  assert.equal(M.sheetStatus({ status: "paid" }), "PENDING");
  assert.equal(M.sheetStatus({ status: "fulfilling" }), "PENDING");
  assert.equal(M.sheetStatus({ status: "failed" }), "CANCEL / REFUND");
  assert.equal(M.sheetStatus({ status: "done", refunded_at: "x" }), "CANCEL / REFUND");
});

test("impor lama: sejak 01/12, dedup N, order panel tidak terduplikasi, idempoten", async () => {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: "p1", order_code: "MN-261213-120000-AAAA", manual_ref: "MN-261213-120000-AAAA", order_source: "manual", manual_meta: { origin: "panel" }, status: "paid", total_idr: 40000, custom_data: {} });
  const rows = [
    { row: 2, tanggal: "2026-11-30T00:00:00+07:00", nama: "LoLen", produk: "SKY GIFT | Blue Cape", status: "DONE", id_order: "GF-261130-084144-96", harga: 435000, qty: 1 },
    { row: 50, tanggal: "2026-12-03T00:00:00+07:00", nama: "Levi", produk: "SKY GIFT | Jeans", status: "DONE", gifter: "SELRA", vip: "NON VIP", diterima: 145000, id_order: "GF-261203-092854-98", harga: 145000, harga_kunci: 145000, qty: 1, friend: "SUDAH BERTEMAN" },
    { row: 51, tanggal: "2026-12-05T00:00:00+07:00", nama: "Sindi", produk: "ROBLOX LOGIN | 500 Robux", status: "PENDING", diterima: 80000, id_order: "", harga: 80000, qty: 1 },
    { row: 52, tanggal: "2026-12-05T00:00:00+07:00", nama: "Sindi", produk: "ROBLOX LOGIN | 500 Robux", status: "CANCEL / REFUND", diterima: 80000, id_order: "", harga: 80000, qty: 1 },
    { row: 141, tanggal: "2026-12-13T00:00:00+07:00", nama: "ZIZI", produk: "Netflix | Monthly Semi Private", status: "PENDING", id_order: "MN-261213-120000-AAAA", harga: 40000, qty: 1 },
  ];
  const deps = { fetchManualSheet: async () => ({ success: true, rows, catalog: [], gifters: [] }) };
  const a = await M.importLegacyManual(deps);
  assert.equal(a.inserted, 3, "2 Sindi beda kunci + Levi; LoLen < 01/12 dilewati");
  assert.equal(a.skippedPanel, 1, "baris tulisan panel tidak diimpor ulang");
  assert.equal(a.skippedOld, 1);
  assert.equal(db.tables.orders.length, 4);
  const levi = db.tables.orders.find((o) => o.manual_ref === "GF-261203-092854-98");
  assert.equal(levi.manual_meta.origin, "sheet");
  assert.equal(levi.order_code, "MS-GF-261203-092854-98");
  assert.equal(levi.status, "done");
  assert.equal(levi.custom_data.friend_preselected, true);
  assert.ok(levi.tg_paid_notified_at && levi.admin_push_sent_at, "impor tidak memicu notif");
  const sindi = db.tables.orders.filter((o) => o.custom_data.buyer_name === "Sindi").map((o) => o.status).sort();
  assert.deepEqual(sindi, ["cancelled", "paid"]);
  const b = await M.importLegacyManual(deps);
  assert.equal(b.inserted, 0, "impor ulang tidak menambah baris");
  assert.equal(b.unchanged, 3);
  assert.equal(db.tables.orders.length, 4);
  // Perubahan di sheet ikut diperbarui, tetap satu baris.
  rows[2].status = "DONE";
  const c = await M.importLegacyManual(deps);
  assert.equal(c.updated, 1);
  assert.equal(db.tables.orders.length, 4);
});

test("order lama tanpa ID ORDER (LEGACY-…) tidak pernah ditulis balik", async () => {
  fetchCalls.length = 0;
  const r = await M.pushManualOrderToSheet({ order_source: "manual", manual_ref: "LEGACY-20261205-X-1", manual_meta: { origin: "sheet" }, order_code: "MS-LEGACY-20261205-X-1" });
  assert.equal(r.skipped, "legacy");
  assert.equal(fetchCalls.length, 0);
});

test("order lama DENGAN ID ORDER: tulis balik hanya kolom status ke baris N yang sama", async () => {
  const o = { order_source: "manual", manual_ref: "GF-261210-1", order_code: "MS-GF-261210-1", status: "done", custom_data: { buyer_name: "Carl lowercase", gifter_code: "VOLTA" }, friend_added_at: "2026-12-11T07:00:00.000Z", manual_meta: { origin: "sheet", adopted_at: "x" } };
  const p = M.toSheetStatusPayload(o);
  assert.deepEqual(Object.keys(p).sort(), ["friend", "gifter", "id_order", "only_status", "status"]);
  assert.equal(p.id_order, "GF-261210-1");
  assert.equal(p.only_status, true);
  assert.equal(p.status, "DONE");
  assert.equal(p.gifter, "VOLTA");
  assert.equal(M.isLegacyWithRef(o), true);
  assert.equal(M.isLegacyNoRef(o), false);
});

test("impor tidak menimpa order lama yang sudah dikelola panel (adopted)", async () => {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: "a1", order_code: "MS-GF-1", manual_ref: "GF-1", order_source: "manual", status: "done", total_idr: 1000, custom_data: { buyer_name: "A" }, manual_meta: { origin: "sheet", adopted_at: "2026-12-13T10:00:00Z" } });
  const rows = [{ row: 60, tanggal: "2026-12-06T00:00:00+07:00", nama: "A", produk: "SKY GIFT | X", status: "PENDING", id_order: "GF-1", harga: 1000, qty: 1 }];
  const r = await M.importLegacyManual({ fetchManualSheet: async () => ({ success: true, rows, catalog: [], gifters: [] }) });
  assert.equal(r.adopted, 1);
  assert.equal(r.updated, 0);
  assert.equal(db.tables.orders[0].status, "done", "status panel dipertahankan");
  assert.equal(db.tables.orders.length, 1);
});

test("migrasi: kolom, kontak opsional hanya untuk manual, dedup manual_ref", async (t) => {
  let PGlite;
  try { ({ PGlite } = await import("@electric-sql/pglite")); } catch { return t.skip("PGlite tidak ada"); }
  const dir = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
  const mig = path.join(dir, "migrations/2026121310_order_manual.sql");
  if (!fs.existsSync(mig)) return t.skip("migrasi tidak ditemukan");
  const pg = new PGlite();
  await pg.exec(`create role anon; create role authenticated;
    create table public.orders (id serial primary key, order_code text unique not null, phone text, email text, status text default 'paid', created_at timestamptz default now());
    alter table public.orders add constraint orders_contact_required check ((phone is not null and length(trim(phone))>0) or (email is not null and length(trim(email))>0));
    grant insert, update, delete on public.orders to anon, authenticated;`);
  await pg.exec(fs.readFileSync(mig, "utf8"));
  await pg.exec(fs.readFileSync(mig, "utf8")); // idempoten
  await pg.query(`insert into orders (order_code, order_source, manual_ref) values ('MN-1','manual','MN-1')`);
  await assert.rejects(pg.query(`insert into orders (order_code) values ('SKY-1')`), /orders_contact_required/);
  await assert.rejects(pg.query(`insert into orders (order_code, order_source, manual_ref) values ('MN-2','manual','MN-1')`), /orders_manual_ref_key/);
  await assert.rejects(pg.query(`insert into orders (order_code, order_source, phone) values ('X','other','1')`), /orders_order_source_chk/);
  const g = await pg.query(`select count(*)::int n from information_schema.role_table_grants where table_name='orders' and grantee in ('anon','authenticated')`);
  assert.equal(g.rows[0].n, 0);
  const rb = path.join(dir, "rollback/2026121310_order_manual_rollback.sql");
  await pg.query(`delete from orders where order_source='manual'`);
  await pg.exec(fs.readFileSync(rb, "utf8"));
  const c = await pg.query(`select count(*)::int n from information_schema.columns where table_name='orders' and column_name in ('order_source','manual_ref','manual_meta')`);
  assert.equal(c.rows[0].n, 0);
});

test("kolom N tidak ditimpa: ID ORDER hasil rumus sheet (id_ref) disimpan jadi manual_ref", async () => {
  db.tables.orders.length = 0;
  const o = { id: "pn1", order_source: "manual", order_code: "MN-261213-130000-BBBB", manual_ref: "MN-261213-130000-BBBB", manual_meta: { origin: "panel", label: "Netflix | Monthly Semi Private" }, status: "paid", custom_data: { buyer_name: "ZIZI" }, qty: 1, product_price_idr: 40000 };
  db.tables.orders.push({ ...o });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.order.id_order);
    return { ok: true, status: 200, json: async () => ({ success: true, action: calls.length === 1 ? "inserted" : "updated", row: 141, id_ref: "NE-261213-130001-141" }) };
  };
  const r = await M.pushManualOrderToSheet(o, { fetchImpl });
  assert.equal(r.id_ref, "NE-261213-130001-141");
  assert.equal(calls[0], "MN-261213-130000-BBBB", "kiriman pertama pakai ID panel (Apps Script memetakannya)");
  assert.equal(db.tables.orders[0].manual_ref, "NE-261213-130001-141", "manual_ref = ID sheet");
  await M.pushManualOrderToSheet(db.tables.orders[0], { fetchImpl });
  assert.equal(calls[1], "NE-261213-130001-141", "kiriman berikutnya mencocokkan lewat ID sheet");
});

test("impor: baris tulisan panel (panel_id) tidak diimpor & manual_ref diperbaiki", async () => {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: "pn2", order_code: "MN-261213-140000-CCCC", manual_ref: "MN-261213-140000-CCCC", order_source: "manual", manual_meta: { origin: "panel" }, status: "paid", total_idr: 40000, custom_data: {} });
  const rows = [{ row: 142, tanggal: "2026-12-13T00:00:00+07:00", nama: "ZIZI", produk: "Netflix | Monthly Semi Private", status: "PENDING", id_order: "NE-261213-140001-142", panel_id: "MN-261213-140000-CCCC", harga: 40000, qty: 1 }];
  const a = await M.importLegacyManual({ fetchManualSheet: async () => ({ success: true, rows, catalog: [], gifters: [] }) });
  assert.equal(a.inserted, 0);
  assert.equal(a.skippedPanel, 1);
  assert.equal(db.tables.orders.length, 1);
  assert.equal(db.tables.orders[0].manual_ref, "NE-261213-140001-142");
});

// ── Multi-item ──
const SHEET_DEPS = { fetchManualSheet: async () => ({ success: true, catalog: CATALOG, gifters: [{ name: "SELRA", sisa_usd: 50 }, { name: "NAT", sisa_usd: 20 }] }), awaitSheet: true };
const GID = "11111111-2222-4333-8444-555555555555";

test("splitByWeight: jumlah tepat, sisa ke item terakhir", () => {
  assert.deepEqual(M.splitByWeight(100, [1, 1, 1]), [33, 33, 34]);
  assert.deepEqual(M.splitByWeight(9.5, [145000, 40000], 2), [7.45, 2.05]);
  assert.equal(M.splitByWeight(431955, [145000, 290000]).reduce((a, b) => a + b, 0), 431955);
  assert.throws(() => M.splitByWeight(100, [0, 0]));
});

test("manual_create_multi: fee dihitung sekali dari total, dibagi sesuai harga, semua tersimpan", async () => {
  db.tables.orders.length = 0;
  fetchCalls.length = 0;
  const r = await M.handleManual(
    "manual_create_multi",
    {
      nama: "zizi", vip: false, metode: "GOPAY POT 1K", nominal: 201000, invoice: "INV9", client_req_id: GID, friend_code: "ABCD-1234",
      items: [
        { label: "SKY GIFT | Cozy Hermit Boots", qty: 1, gifter: "SELRA", friend: "sudah" },
        { label: "Netflix | Monthly Semi Private", qty: 1 },
        { label: "ROBLOX LOGIN | 80 Robux", qty: 1 },
      ],
    },
    { user_id: null, label: "test" },
    SHEET_DEPS,
  );
  assert.equal(r.ok, true, r.message);
  assert.equal(r.orders.length, 3);
  const rows = db.tables.orders;
  assert.equal(rows.length, 3);
  const recv = rows.map((o) => o.manual_meta.received_idr);
  assert.equal(recv.reduce((a, b) => a + b, 0), 200000, "potongan GOPAY POT 1K hanya sekali");
  assert.equal(rows.map((o) => o.manual_meta.paid_amount).reduce((a, b) => a + b, 0), 201000);
  assert.equal(rows[0].custom_data.gifter_code, "SELRA");
  assert.equal(rows[0].custom_data.friend_code, "ABCD-1234");
  assert.equal(rows[1].custom_data.gifter_code, undefined, "item non-gift tanpa gifter");
  assert.deepEqual(rows.map((o) => o.manual_meta.group.index), [1, 2, 3]);
  assert.equal(new Set(rows.map((o) => o.manual_meta.client_req_id)).size, 3);
  assert.deepEqual(fetchCalls, ["manual_order_upsert", "manual_order_upsert", "manual_order_upsert"]);

  // Ulang dengan kunci yang sama (timeout / klik dua kali) → tidak dobel.
  const again = await M.handleManual("manual_create_multi", { nama: "zizi", metode: "QRIS", nominal: 1, client_req_id: GID, items: [{ label: "Netflix | Monthly Semi Private" }, {}, {}] }, { label: "t" }, SHEET_DEPS);
  assert.equal(again.ok, true);
  assert.equal(again.data.duplicate, true);
  assert.equal(db.tables.orders.length, 3);
});

test("manual_create_multi: QRIS >100rb dari total walau tiap item <100rb", async () => {
  db.tables.orders.length = 0;
  const r = await M.handleManual(
    "manual_create_multi",
    { nama: "a", metode: "QRIS", nominal: 120000, client_req_id: "21111111-2222-4333-8444-555555555555", items: [{ label: "Netflix | Monthly Semi Private", qty: 1 }, { label: "ROBLOX LOGIN | 80 Robux", qty: 5 }] },
    { label: "t" },
    SHEET_DEPS,
  );
  assert.equal(r.ok, true, r.message);
  assert.equal(db.tables.orders.reduce((a, o) => a + o.manual_meta.received_idr, 0), Math.round(120000 * 0.993));
});

test("manual_create_multi: satu item salah → tidak ada yang tersimpan", async () => {
  db.tables.orders.length = 0;
  const bad = [
    [{ label: "Netflix | Monthly Semi Private" }, { label: "SKY GIFT | Cozy Hermit Boots", friend: "sudah" }], // gift tanpa gifter
    [{ label: "Netflix | Monthly Semi Private" }, { label: "TIDAK ADA | X" }],
    [{ label: "Netflix | Monthly Semi Private", gifter: "SELRA" }],
    [{ label: "SKY GIFT | Cozy Hermit Boots", gifter: "HANTU", friend: "sudah" }],
    [],
  ];
  for (const items of bad) {
    const r = await M.handleManual("manual_create_multi", { nama: "a", metode: "BCA", nominal: 50000, client_req_id: "31111111-2222-4333-8444-555555555555", items }, { label: "t" }, SHEET_DEPS);
    assert.equal(r.ok, false, JSON.stringify(items));
    assert.equal(r.status, 400);
  }
  assert.equal(db.tables.orders.length, 0);
  const noKey = await M.handleManual("manual_create_multi", { nama: "a", metode: "BCA", nominal: 50000, items: [{ label: "Netflix | Monthly Semi Private" }] }, { label: "t" }, SHEET_DEPS);
  assert.equal(noKey.status, 400);
  const many = await M.handleManual("manual_create_multi", { nama: "a", metode: "BCA", nominal: 50000, client_req_id: "41111111-2222-4333-8444-555555555555", items: Array.from({ length: 21 }, () => ({ label: "Netflix | Monthly Semi Private" })) }, { label: "t" }, SHEET_DEPS);
  assert.equal(many.ok, false);
});

test("splitByWeight: tidak pernah minus (largest remainder)", () => {
  const r = M.splitByWeight(3, [1, 1, 1, 1, 1, 1]);
  assert.equal(r.reduce((a, b) => a + b, 0), 3);
  assert.ok(r.every((x) => x >= 0), JSON.stringify(r));
});

test("manual_create_multi: kunci bentrok tapi isian beda / sebagian → tolak, bukan 'sukses'", async () => {
  db.tables.orders.length = 0;
  const gid = "51111111-2222-4333-8444-555555555555";
  // Hanya item ke-2 yang "ada" (mis. sisa percobaan lain) → 409, tidak insert apa pun.
  db.tables.orders.push({ id: "x", order_code: "MN-X", order_source: "manual", status: "paid", total_idr: 1, manual_meta: { client_req_id: M.itemReqId(gid, 1) } });
  const r = await M.handleManual("manual_create_multi", { nama: "a", metode: "BCA", nominal: 50000, client_req_id: gid, items: [{ label: "Netflix | Monthly Semi Private" }, { label: "ROBLOX LOGIN | 80 Robux" }] }, { label: "t" }, SHEET_DEPS);
  assert.equal(r.ok, false);
  assert.equal(r.status, 409);
  assert.equal(db.tables.orders.length, 1);
});

test("impor lama: pre-order 02/12 ikut; jam order diambil dari ID ORDER (urutan manual vs web)", async () => {
  db.tables.orders.length = 0;
  const rows = [
    { row: 16, tanggal: "2026-12-02T00:00:00+07:00", nama: "Kevy", produk: "SKY GIFT | Wondrous Snowflake", status: "PENDING", gifter: "SELRA 1", id_order: "GF-261202-120705-126", harga: 72500, qty: 1, friend: "SUDAH BERTEMAN", jadwal: "2026-12-18T15:00:00+07:00" },
    { row: 60, tanggal: "2026-12-05T00:00:00+07:00", nama: "Beda Hari", produk: "SKY GIFT | Jeans", status: "PENDING", id_order: "GF-261204-235959-60", harga: 1000, qty: 1 },
  ];
  const a = await M.importLegacyManual({ fetchManualSheet: async () => ({ success: true, rows, catalog: [], gifters: [] }) });
  assert.equal(a.inserted, 2);
  assert.equal(a.skippedOld, 0);
  const kevy = db.tables.orders.find((o) => o.manual_ref === "GF-261202-120705-126");
  assert.equal(kevy.status, "paid");
  assert.equal(kevy.created_at, "2026-12-02T05:07:05.000Z");
  assert.equal(kevy.paid_at, "2026-12-02T05:07:05.000Z");
  assert.equal(kevy.scheduled_send_at, "2026-12-18T08:00:00.000Z");
  // ID dari hari lain → tetap pakai tanggal kolom (jam tidak diketahui).
  assert.equal(db.tables.orders.find((o) => o.manual_ref === "GF-261204-235959-60").created_at, "2026-12-04T17:00:00.000Z");
  assert.equal(M.refTimeIso("LEGACY-20261205-ABC-1"), null);
  assert.equal(M.refTimeIso("MN-261218-104559-XHJD"), "2026-12-18T03:45:59.000Z");
});
