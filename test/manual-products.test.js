// Menu panel "Produk manual": validasi, modal khusus owner, ganti nama, saklar web.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeDb } from "./fake-db.js";

mock.module("../src/supabase.js", { namedExports: { supabase: makeDb({}) } });
const M = await import("../src/manual-products.js");
const actor = { user_id: "a-1", label: "admin@x" };

test("slug/SKU sama dengan rumus APP PREMIUM H/I", () => {
  assert.equal(M.appSku("Canva Pro", "Member 1 Month"), "canva-pro--member-1-month");
  assert.equal(M.appSku("Netflix", "Monthly 1P2U"), "netflix--monthly-1p2u");
  assert.equal(M.appGameSlug("CapCut Pro"), "app-capcut-pro");
  assert.equal(M.appGameSlug(" Alight  Motion! "), "app-alight-motion");
  assert.equal(M.appLabel(" Netflix ", "1 Day "), "Netflix | 1 Day");
});

test("validateAppProduct: wajib, angka bulat, VIP ≤ normal, tanpa rumus/pipa", () => {
  const base = { app: "Netflix", paket: "1 Day", harga: "5000", status: "aktif" };
  const v = M.validateAppProduct(base);
  assert.deepEqual(v.value, { match: "", app: "Netflix", paket: "1 Day", harga: 5000, harga_vip: null, kategori: "", status: "AKTIF", request_id: "" });
  assert.match(M.validateAppProduct({ ...base, app: "" }).error, /app wajib/);
  assert.match(M.validateAppProduct({ ...base, paket: "=IMPORTXML(1)" }).error, /tidak boleh/);
  assert.match(M.validateAppProduct({ ...base, paket: "A | B" }).error, /tidak boleh/);
  assert.match(M.validateAppProduct({ ...base, harga: "5.000" }).error, /angka bulat/);
  assert.match(M.validateAppProduct({ ...base, harga: 0 }).error, /lebih dari 0/);
  assert.match(M.validateAppProduct({ ...base, harga: 60_000_000 }).error, /terlalu besar/);
  assert.match(M.validateAppProduct({ ...base, harga_vip: 6000 }).error, /VIP tidak boleh lebih mahal/);
  assert.equal(M.validateAppProduct({ ...base, harga_vip: "" }).value.harga_vip, null);
  assert.equal(M.validateAppProduct({ ...base, harga_vip: 4500 }).value.harga_vip, 4500);
  assert.match(M.validateAppProduct({ ...base, status: "SOLD" }).error, /AKTIF atau HABIS/);
  assert.match(M.validateAppProduct({ ...base, kategori: "+1" }).error, /Kategori/);
  assert.equal(M.validateAppProduct({ ...base, web: true }).value.web, true);
  assert.equal("web" in M.validateAppProduct({ ...base, web: "ya" }).value, false);
});

test("modal: hanya owner; non-owner → 403", () => {
  const base = { app: "Netflix", paket: "1 Day", harga: 5000, modal: "1000" };
  const r = M.validateAppProduct(base, { owner: false });
  assert.equal(r.status, 403);
  assert.match(r.error, /owner/);
  assert.equal(M.validateAppProduct(base, { owner: true }).value.modal, 1000);
  assert.equal("modal" in M.validateAppProduct({ ...base, modal: "" }, { owner: false }).value, false);
  assert.match(M.validateAppProduct({ ...base, modal: "-5" }, { owner: true }).error, /Modal/);
});

test("validateStatus: hanya tab yang disetujui", () => {
  assert.deepEqual(M.validateStatus({ tab: "SKY GIFT", label: "SKY GIFT | Cape", status: "habis" }).value, { tab: "SKY GIFT", label: "SKY GIFT | Cape", status: "HABIS" });
  for (const t of ["ROBLOX LOGIN", "MLBB", "HEARTOPIA 2", "HARIAN", ""]) assert.match(M.validateStatus({ tab: t, label: "x", status: "HABIS" }).error, /Tab tidak boleh/);
  assert.match(M.validateStatus({ tab: "SKY ID", label: "", status: "AKTIF" }).error, /kosong/);
});

test("toPanelList: modal dibuang untuk non-owner, tab asing dibuang", () => {
  const raw = {
    web_ready: true,
    apps: [{ app: "Netflix", paket: "1 Day", label: "Netflix | 1 Day", modal: 1000, harga: 5000, harga_vip: null, status: "AKTIF", web: false, sku: "x", row: 9 }],
    toggles: [{ tab: "SKY ID", label: "SKY ID | Single Pass", status: "HABIS", row: 5 }, { tab: "ROBLOX LOGIN", label: "x", status: "AKTIF" }],
  };
  const admin = M.toPanelList(raw, false);
  assert.equal("modal" in admin.apps[0], false);
  assert.equal("row" in admin.apps[0], false);
  assert.equal(admin.apps[0].web, false);
  assert.deepEqual(admin.toggles, [{ tab: "SKY ID", label: "SKY ID | Single Pass", status: "HABIS" }]);
  assert.equal(M.toPanelList(raw, true).apps[0].modal, 1000);
  assert.doesNotMatch(JSON.stringify(admin), /modal|sku/i);
});

function setup({ owner = false, script, orders = [], products = [] } = {}) {
  const db = makeDb({ orders, products, admin_audit_log: [] });
  const calls = [];
  const deps = {
    supabase: db,
    isOwner: async () => owner,
    callScript: async (payload, opts) => {
      calls.push({ payload, opts });
      return script(payload);
    },
  };
  return { db, calls, deps };
}

test("list: owner meminta modal ke Apps Script, admin tidak", async () => {
  for (const owner of [true, false]) {
    const { calls, deps } = setup({ owner, script: () => ({ success: true, web_ready: false, apps: [], toggles: [] }) });
    const r = await M.handleManualProducts("manual_product_list", {}, actor, deps);
    assert.equal(r.status, 200);
    assert.equal(calls[0].payload.action, "manual_product_list");
    assert.equal(calls[0].payload.with_modal, owner);
    assert.equal(r.data.owner, owner);
  }
});

test("save: admin mengirim modal → 403 tanpa memanggil Apps Script", async () => {
  const { calls, deps } = setup({ script: () => ({ success: true }) });
  const r = await M.handleManualProducts("manual_product_save", { app: "Netflix", paket: "1 Day", harga: 5000, modal: 1000 }, actor, deps);
  assert.equal(r.status, 403);
  assert.equal(calls.length, 0);
});

test("save: ganti nama label yang sudah dipesan ditolak (DB)", async () => {
  const orders = [{ id: "o1", game_slug: "app-netflix", product_name: "3 Days", manual_meta: null }];
  const { calls, deps } = setup({ orders, script: () => ({ success: true }) });
  const r = await M.handleManualProducts("manual_product_save", { match: "Netflix | 3 Days", app: "Netflix", paket: "3 Hari", harga: 10000 }, actor, deps);
  assert.equal(r.status, 409);
  assert.match(r.message, /sudah pernah dipesan/);
  assert.equal(calls.length, 0);
  // Order manual (label) juga dihitung.
  const s2 = setup({ orders: [{ id: "o2", game_slug: "manual", product_name: "x", manual_meta: { label: "Canva Pro | Owner 1 Month" } }], script: () => ({ success: true }) });
  const r2 = await M.handleManualProducts("manual_product_save", { match: "Canva Pro | Owner 1 Month", app: "Canva Pro", paket: "Owner 30 Days", harga: 20000 }, actor, s2.deps);
  assert.equal(r2.status, 409);
  // Edit harga tanpa ganti nama tidak dicek.
  const s3 = setup({ orders, script: () => ({ success: true, row: 10, created: false, sku: "netflix--3-days", prev: { label: "Netflix | 3 Days", sku: "netflix--3-days", web: true }, web_ready: false, web: null }) });
  const r3 = await M.handleManualProducts("manual_product_save", { match: "Netflix | 3 Days", app: "Netflix", paket: "3 Days", harga: 11000 }, actor, s3.deps);
  assert.equal(r3.status, 200);
  assert.equal(s3.calls[0].payload.action, "manual_product_upsert");
  assert.equal(s3.calls[0].payload.harga, 11000);
});

test("save: Tampil di web OFF → products.admin_hidden; ON lagi → dibuka", async () => {
  const products = [{ id: "p1", supplier: "manual", supplier_sku: "netflix--1-day", admin_hidden: false, is_available: true }];
  const off = setup({ products, script: () => ({ success: true, row: 9, created: false, sku: "netflix--1-day", prev: { label: "Netflix | 1 Day", sku: "netflix--1-day", web: true }, web_ready: true, web: false }) });
  const r = await M.handleManualProducts("manual_product_save", { match: "Netflix | 1 Day", app: "Netflix", paket: "1 Day", harga: 5000, web: false }, actor, off.deps);
  assert.equal(r.status, 200);
  assert.equal(products[0].admin_hidden, true);
  assert.equal(products[0].is_available, false);
  const on = setup({ products, script: () => ({ success: true, row: 9, created: false, sku: "netflix--1-day", prev: { label: "Netflix | 1 Day", sku: "netflix--1-day", web: false }, web_ready: true, web: true }) });
  await M.handleManualProducts("manual_product_save", { match: "Netflix | 1 Day", app: "Netflix", paket: "1 Day", harga: 5000, web: true }, actor, on.deps);
  assert.equal(products[0].admin_hidden, false);
  assert.equal(on.db.tables.admin_audit_log.length, 1);
});

test("save: ganti nama (belum dipesan) menyembunyikan produk SKU lama", async () => {
  const products = [{ id: "p1", supplier: "manual", supplier_sku: "zoom--1-bulan", admin_hidden: false, is_available: true }];
  const s = setup({ products, script: () => ({ success: true, row: 20, created: false, sku: "zoom--1-month", prev: { label: "Zoom | 1 Bulan", sku: "zoom--1-bulan", web: true }, web_ready: true, web: true }) });
  const r = await M.handleManualProducts("manual_product_save", { match: "Zoom | 1 Bulan", app: "Zoom", paket: "1 Month", harga: 9000 }, actor, s.deps);
  assert.equal(r.status, 200);
  assert.equal(products[0].admin_hidden, true);
});

test("save: pesan Apps Script diteruskan (app baru sebelum kolom web siap → 409)", async () => {
  const s = setup({ script: () => ({ success: false, message: "Tambah app baru belum bisa: kolom TAMPIL DI WEB di APP PREMIUM belum dipasang" }) });
  const r = await M.handleManualProducts("manual_product_save", { app: "Zoom", paket: "1 Month", harga: 9000 }, actor, s.deps);
  assert.equal(r.status, 409);
  assert.match(r.message, /belum dipasang/);
});

test("status: toggle diteruskan + audit hanya bila berubah", async () => {
  const s = setup({ script: (p) => ({ success: true, row: 3, before: "AKTIF", status: p.status }) });
  const r = await M.handleManualProducts("manual_product_status", { tab: "PRODUK LAIN", label: "JOKI MLBB | Duo Boost Epic per Star", status: "HABIS" }, actor, s.deps);
  assert.equal(r.status, 200);
  assert.deepEqual(s.calls[0].payload, { action: "manual_product_status", tab: "PRODUK LAIN", label: "JOKI MLBB | Duo Boost Epic per Star", status: "HABIS" });
  assert.equal(s.db.tables.admin_audit_log.length, 1);
  const bad = await M.handleManualProducts("manual_product_status", { tab: "MLBB", label: "MLBB | 86", status: "HABIS" }, actor, s.deps);
  assert.equal(bad.status, 400);
});

test("admin-api merutekan manual_product_* ke modul ini (sebelum manual_*)", () => {
  const src = readFileSync(new URL("../src/admin-api.js", import.meta.url), "utf8");
  const a = src.indexOf('action.startsWith("manual_product_")');
  const b = src.indexOf('action.startsWith("manual_")');
  assert.ok(a > 0 && b > a);
  assert.match(src, /handleManualProducts\(action, body\?\.params, actor\)/);
  assert.match(src, /action === "manual_stock_add"/);
});

test("balasan Apps Script tanpa bentuk yang benar = gagal, bukan disimpan", async () => {
  // doPost lama (rute belum dipasang) bisa membalas {success:true} tanpa data.
  for (const [action, params] of [
    ["manual_product_list", {}],
    ["manual_product_save", { app: "Netflix", paket: "1 Day", harga: 5000 }],
    ["manual_product_status", { tab: "SKY ID", label: "SKY ID | Single Pass", status: "HABIS" }],
  ]) {
    for (const reply of [{ success: true }, { items: [] }, { success: "true", apps: [], row: 2 }, { success: true, row: "x" }]) {
      const s = setup({ script: () => reply });
      const r = await M.handleManualProducts(action, params, actor, s.deps);
      assert.equal(r.ok, false, `${action} ${JSON.stringify(reply)}`);
      assert.doesNotMatch(r.message, /disimpan|ditambahkan/);
      assert.equal(s.db.tables.admin_audit_log.length, 0);
    }
  }
  const busy = setup({ script: () => ({ success: false, message: "Sheet sedang sibuk, coba lagi" }) });
  const rb = await M.handleManualProducts("manual_product_save", { app: "Netflix", paket: "1 Day", harga: 5000 }, actor, busy.deps);
  assert.equal(rb.status, 409);
  assert.match(rb.message, /sibuk/);
});

test("validateStockAdd: angka bulat 1–10000, SKU dari app/paket, catatan baru/tambah", () => {
  const v = M.validateStockAdd({ app: "Disney", paket: "1 Month", qty: "25", baru: true, request_id: "abcdef12-stok" });
  assert.deepEqual(v.value, { app: "Disney", paket: "1 Month", sku: "disney--1-month", qty: 25, note: "Stok awal", request_id: "abcdef12-stok" });
  assert.equal(M.validateStockAdd({ app: "Netflix", paket: "1 Day", qty: 3 }).value.note, "Tambah stok (panel)");
  for (const qty of [0, -1, "1.5", "abc", "", 10_001]) assert.match(M.validateStockAdd({ app: "Netflix", paket: "1 Day", qty }).error, /1–10000/);
  assert.match(M.validateStockAdd({ app: "=X()", paket: "1 Day", qty: 1 }).error, /tidak boleh/);
  assert.match(M.validateStockAdd({ app: "", paket: "1 Day", qty: 1 }).error, /wajib/);
});

test("manual_stock_add: baris riwayat + stok web naik + audit + poke recompute", async () => {
  const products = [{ id: "p1", supplier: "manual", supplier_sku: "netflix--1-day", stock_qty: 7 }];
  const s = setup({ products, script: (p) => ({ success: true, row: 35, sku: p.sku, qty: p.qty, stok: 12, stok_row: 9 }) });
  const pokes = [];
  s.deps.pokeStock = async (src) => pokes.push(src);
  const r = await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 5, request_id: "req-12345678" }, actor, s.deps);
  assert.equal(r.status, 200);
  assert.deepEqual(s.calls[0].payload, { action: "manual_stock_add", app: "Netflix", paket: "1 Day", sku: "netflix--1-day", qty: 5, note: "Tambah stok (panel)", request_id: "req-12345678" });
  assert.equal(products[0].stock_qty, 12);
  assert.equal(r.data.stok_web, 12);
  assert.match(r.message, /\+5/);
  assert.equal(s.db.tables.admin_audit_log.length, 1);
  assert.equal(s.db.tables.admin_audit_log[0].action, "manual_stock_add");
  await new Promise((res) => setImmediate(res));
  assert.deepEqual(pokes, ["panel:manual_stock_add"]);
});

test("manual_stock_add: kiriman ulang / paket belum di web / STOK berupa rumus → DB tidak naik dua kali", async () => {
  const products = [{ id: "p1", supplier: "manual", supplier_sku: "netflix--1-day", stock_qty: 7 }];
  const dup = setup({ products, script: (p) => ({ success: true, row: 35, sku: p.sku, stok: 12, duplicate: true }) });
  dup.deps.pokeStock = async () => {};
  const r = await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 5 }, actor, dup.deps);
  assert.equal(r.status, 200);
  assert.equal(products[0].stock_qty, 7);
  assert.equal(dup.db.tables.admin_audit_log.length, 0);
  const fresh = setup({ script: (p) => ({ success: true, row: 36, sku: p.sku, stok: 10, created_row: true }) });
  fresh.deps.pokeStock = async () => {};
  const r2 = await M.handleManualProducts("manual_stock_add", { app: "Disney", paket: "1 Month", qty: 10, baru: true }, actor, fresh.deps);
  assert.equal(r2.status, 200);
  assert.equal(r2.data.stok_web, null);
  assert.equal(fresh.calls[0].payload.note, "Stok awal");
  const f = setup({ products, script: (p) => ({ success: true, row: 37, sku: p.sku, stok: 40, d_formula: true }) });
  f.deps.pokeStock = async () => {};
  await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 5 }, actor, f.deps);
  assert.equal(products[0].stock_qty, 7);
});

test("manual_stock_add: script belum terpasang → 501 pesan jelas, tanpa audit", async () => {
  for (const reply of [{ success: false, message: "Unknown action" }, { success: true }, { success: true, items: [] }, { success: true, row: 5, sku: "lain--x", stok: 1 }]) {
    const s = setup({ script: () => reply });
    const r = await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 1 }, actor, s.deps);
    assert.equal(r.status, 501, JSON.stringify(reply));
    assert.match(r.message, /script belum terpasang/);
    assert.equal(s.db.tables.admin_audit_log.length, 0);
  }
  const busy = setup({ script: () => ({ success: false, message: "Sheet sibuk, coba lagi" }) });
  assert.equal((await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 1 }, actor, busy.deps)).status, 409);
  const bad = setup({ script: () => ({ success: true }) });
  const rb = await M.handleManualProducts("manual_stock_add", { app: "Netflix", paket: "1 Day", qty: 0 }, actor, bad.deps);
  assert.equal(rb.status, 400);
  assert.equal(bad.calls.length, 0);
});

test("bumpDbStock: produk yang dibuat sheet-sync setelah langkah Sheet dimulai tidak dinaikkan lagi (race stok dobel)", async () => {
  const { bumpDbStock } = await import("../src/manual-products.js");
  const rows = [{ id: "p1", supplier: "manual", supplier_sku: "disney--1-month", stock_qty: 10, created_at: "2026-12-16T05:00:03Z" }];
  const db = makeDb({ products: rows });
  const r = await bumpDbStock(db, "disney--1-month", 10, { createdSince: "2026-12-16T05:00:00Z" });
  assert.equal(r.ok, false);
  assert.equal(r.missing, true);
  assert.equal(rows[0].stock_qty, 10, "stok tidak dobel");
  const old = await bumpDbStock(db, "disney--1-month", 5, { createdSince: "2026-12-16T06:00:00Z" });
  assert.equal(old.ok, true);
  assert.equal(rows[0].stock_qty, 15);
});
