// Stok awal produk app premium baru (QC blocker 16/12): produk stock_qty yang dibuat
// sheet-sync tidak boleh NULL — ambil dari kolom STOK ✏️ Sheet, cadangan catatan panel.
// Juga: kiriman ulang manual_stock_add (duplicate) tetap menaikkan DB bila belum.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ games: [], products: [], admin_audit_log: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
process.env.APPS_SCRIPT_URL = "https://script.test/exec";
process.env.APPS_SCRIPT_SECRET = "test-secret";

let sheetReply = () => ({ success: true, stocks: {} });
let pricelist = [];
const posts = [];
globalThis.fetch = async (url, init) => {
  if (!init?.method || init.method === "GET") return { ok: true, status: 200, json: async () => ({ items: pricelist }) };
  const body = JSON.parse(init.body);
  posts.push(body.action);
  if (body.action === "manual_stock_get") return { ok: true, status: 200, json: async () => sheetReply(body) };
  return { ok: true, status: 200, json: async () => ({ success: true, message: "ok" }) };
};

const S = await import("../src/sheet-sync.js");
const M = await import("../src/manual-products.js");

function reset({ products = [], audit = [] } = {}) {
  db.tables.games.splice(0, db.tables.games.length, { id: "g-app", slug: "app-disney", stock_mode: "stock_qty" }, { id: "g-mlbb", slug: "mlbb", stock_mode: "unlimited" });
  db.tables.products.splice(0, db.tables.products.length, ...products);
  db.tables.admin_audit_log.splice(0, db.tables.admin_audit_log.length, ...audit);
  posts.length = 0;
}
const item = { game_slug: "app-disney", supplier_sku: "disney--1-month", name: "1 Month", price_idr: 30000, cost_idr: 0, available: true, row_index: 3 };

test("stockInitSkus: hanya game stock_qty yang baru / stock_qty NULL", () => {
  const modes = new Map([["app-disney", "stock_qty"], ["mlbb", "unlimited"]]);
  const items = [item, { ...item, supplier_sku: "disney--1-year" }, { ...item, supplier_sku: "disney--1-day" }, { game_slug: "mlbb", supplier_sku: "mlbb-86" }];
  const existing = new Map([["disney--1-year", { stock_qty: 4 }], ["disney--1-day", { stock_qty: null }]]);
  assert.deepEqual(S.stockInitSkus(items, existing, modes), ["disney--1-month", "disney--1-day"]);
});

test("paket baru + Tambah stok 10: INSERT mendapat stok 10 dari Sheet (bukan NULL)", async () => {
  reset();
  pricelist = [item];
  sheetReply = (b) => ({ success: true, stocks: Object.fromEntries(b.skus.map((k) => [k, 10])) });
  const r = await S.pullPricelist();
  assert.equal(r.success, true);
  const p = db.tables.products.find((x) => x.supplier_sku === "disney--1-month");
  assert.equal(p.stock_qty, 10);
  assert.ok(posts.includes("manual_stock_get"));
});

test("Sheet tak terbaca → pakai catatan panel (manual_stock_pending) sekali, lalu ditandai", async () => {
  reset({ audit: [{ id: "a1", action: "manual_stock_pending", after: { sku: "disney--1-month", qty: 10 }, created_at: "2026-12-16T01:00:00Z" }] });
  pricelist = [item];
  sheetReply = () => ({ success: false, error: "boom" });
  await S.pullPricelist();
  assert.equal(db.tables.products[0].stock_qty, 10);
  assert.ok(db.tables.admin_audit_log.some((x) => x.action === "manual_stock_pending_applied" && x.after.sku === "disney--1-month"));
  // Penanda diterapkan → tidak dipakai lagi.
  db.tables.admin_audit_log.find((x) => x.action === "manual_stock_pending_applied").created_at = "2026-12-16T02:00:00Z";
  assert.equal(await M.pendingPanelStock(db, "disney--1-month"), 0);
});

test("tidak diketahui → 0 (bukan NULL); stock_qty NULL lama diperbaiki dari Sheet; produk lama tidak disentuh", async () => {
  reset();
  pricelist = [item];
  sheetReply = () => ({ success: true, stocks: {} });
  await S.pullPricelist();
  assert.equal(db.tables.products[0].stock_qty, 0);

  reset({ products: [{ id: "p1", supplier: "manual", supplier_sku: "disney--1-month", game_id: "g-app", name: "1 Month", price_idr: 30000, cost_idr: 0, is_available: true, sort_order: 3, stock_qty: null }] });
  sheetReply = () => ({ success: true, stocks: { "disney--1-month": 7 } });
  await S.pullPricelist();
  assert.equal(db.tables.products[0].stock_qty, 7);

  reset({ products: [{ id: "p1", supplier: "manual", supplier_sku: "disney--1-month", game_id: "g-app", name: "1 Month", price_idr: 30000, cost_idr: 0, is_available: true, sort_order: 3, stock_qty: 5 }] });
  sheetReply = () => ({ success: true, stocks: { "disney--1-month": 99 } });
  await S.pullPricelist();
  assert.equal(db.tables.products[0].stock_qty, 5);
  assert.ok(!posts.includes("manual_stock_get"));
});

const actor = { user_id: "a-1", label: "admin@x" };
const deps = (script) => ({ supabase: db, isOwner: async () => false, callScript: async (p) => script(p), pokeStock: async () => {} });

test("manual_stock_add paket baru: dicatat + pesan jelas (bukan gagal)", async () => {
  reset();
  const r = await M.handleManualProducts("manual_stock_add", { app: "Disney", paket: "1 Month", qty: 10, baru: true, request_id: "req-new-0001" }, actor, deps((p) => ({ success: true, row: 40, sku: p.sku, stok: 10, created_row: true })));
  assert.equal(r.ok, true);
  assert.equal(r.data.pending, true);
  assert.equal(r.message, "Stok 10 dicatat; muncul di web setelah produk tersinkron (±5 menit).");
  assert.equal(await M.pendingPanelStock(db, "disney--1-month"), 10);
});

test("kiriman ulang (duplicate): DB dinaikkan bila langkah DB belum tercatat, tidak dobel bila sudah", async () => {
  reset({ products: [{ id: "p1", supplier: "manual", supplier_sku: "disney--1-month", stock_qty: 3 }] });
  const dup = (p) => ({ success: true, row: 40, sku: p.sku, stok: 13, duplicate: true });
  const r1 = await M.handleManualProducts("manual_stock_add", { app: "Disney", paket: "1 Month", qty: 10, request_id: "req-dup-0001" }, actor, deps(dup));
  assert.equal(r1.ok, true);
  assert.equal(db.tables.products[0].stock_qty, 13);
  assert.match(r1.message, /Sisa stok 13\./);
  const r2 = await M.handleManualProducts("manual_stock_add", { app: "Disney", paket: "1 Month", qty: 10, request_id: "req-dup-0001" }, actor, deps(dup));
  assert.equal(r2.ok, true);
  assert.equal(db.tables.products[0].stock_qty, 13);
  assert.equal(db.tables.admin_audit_log.filter((x) => x.action === "manual_stock_add").length, 1);
});
