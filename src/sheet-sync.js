// ═══════════════════════════════════════════════════════════
// Google Sheet ↔ Supabase sync (via Apps Script Web App)
//
// pullPricelist():    GET Apps Script → upsert products in Supabase
// pushOrderToSheet(): POST Apps Script → upsert row in ORDER WEB tab
// ═══════════════════════════════════════════════════════════

import { markSheetSynced } from "./sheet-resync.js";
import { ownStockModalIdr } from "./robux-stock.js";
import { isHeartOrder } from "./heart/hooks.js";
import { isJokiOrder } from "./joki/hooks.js";
import { supabase } from "./supabase.js";
import { isManualOrder, pushManualOrderToSheet } from "./manual-order.js";
import { receivedIdr, loadPaypalFeeSettings, storeAbsorbedFeeIdr } from "./money.js";
import { cartFeeShares, loadCartRows } from "./cart.js";
import { initialStocks, markPendingApplied } from "./manual-products.js";
import { isProductionEnv } from "./env-mode.js";
import { isSharingMember } from "./sharing.js";

const APPS_SCRIPT_URL = process.env.APPS_SCRIPT_URL;
const APPS_SCRIPT_SECRET = process.env.APPS_SCRIPT_SECRET;

// Sheet is a REAL financial book — don't pollute with sandbox test orders.
// Hera's Claude-chat explicitly asked to gate on *_IS_PRODUCTION. Was
// MIDTRANS_IS_PRODUCTION / MIDTRANS_ENV before 2026-11-30 payment gateway
// swap. Now gated on EITHER gateway being production, because
// active_payment_gateway can route through DOKU or iPaymu and either
// path produces real settlement rows that belong in the sheet.
const ANY_GATEWAY_IS_PRODUCTION = isProductionEnv();

// Merchant-absorbed fees (iPaymu QRIS 0.5%/0.7%, QRIS GoPay 0/0.7%) and the
// PayPal DITERIMA rule live in src/money.js (env knobs IPAYMU_QRIS_FEE_PCT,
// IPAYMU_QRIS_FEE_PCT_HIGH, IPAYMU_QRIS_TIER_IDR, QRIS_GOPAY_FEE_PCT,
// QRIS_GOPAY_FEE_TIER_IDR are read there).

// ─────────────────────────────────────────────
// Pull pricelist from Sheet → upsert products
// ─────────────────────────────────────────────
// Compare two timestamps that may come back in different ISO shapes
// (PostgREST "+00:00" vs Apps Script "Z"). null == null.
function sameTs(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return new Date(a).getTime() === new Date(b).getTime();
}

// SKU yang butuh stok awal: game stock_qty, produk belum ada / stock_qty NULL.
export function stockInitSkus(items, existingBySku, stockModeBySlug) {
  const out = [];
  for (const it of items) {
    if (stockModeBySlug.get(it.game_slug) !== "stock_qty" || !it.supplier_sku) continue;
    const cur = existingBySku.get(it.supplier_sku);
    if (!cur || cur.stock_qty == null) out.push(it.supplier_sku);
  }
  return [...new Set(out)];
}

export async function pullPricelist() {
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) {
    console.warn("⚠️  APPS_SCRIPT_URL / APPS_SCRIPT_SECRET not set");
    return { success: false, message: "not configured" };
  }

  const url = `${APPS_SCRIPT_URL}?action=pricelist&key=${encodeURIComponent(APPS_SCRIPT_SECRET)}`;
  let data;
  try {
    const res = await fetch(url, { redirect: "follow" });
    data = await res.json();
  } catch (e) {
    console.error("Sheet pull error:", e.message);
    return { success: false, message: e.message };
  }

  if (data.error) {
    console.error("Apps Script error:", data.error);
    return { success: false, message: data.error };
  }

  const items = data.items || [];
  if (!items.length) return { success: true, inserted: 0, updated: 0 };

  // Fetch all games we need in one query, including stock_mode so we can
  // honour the owner's sheet-driven game management: a slug's stock_mode
  // decides whether sheet-sync may write is_available for it or must leave
  // that column alone (Apps Script owns it for saldo_driven / stock_qty,
  // uniplay sync owns it for uniplay).
  const slugs = [...new Set(items.map((i) => i.game_slug))];
  const { data: games } = await supabase.from("games").select("id, slug, stock_mode").in("slug", slugs);
  const gameBySlug = new Map((games || []).map((g) => [g.slug, g.id]));
  const stockModeBySlug = new Map((games || []).map((g) => [g.slug, g.stock_mode]));

  // Pre-fetch current state of every sku we might touch so we can skip no-op
  // writes. Cutting ~90% of upsert calls here is the quickest way to stop
  // blowing through Supabase's free-tier log quota (observed >1 GB/mo before).
  const skus = items.map((i) => i.supplier_sku);
  const PROD_COLS = "id, supplier_sku, game_id, name, price_idr, cost_idr, price_vip_idr, is_available, sort_order, usd_price, event_start, event_end, stock_qty";
  const selectExisting = (cols) =>
    supabase.from("products").select(cols).eq("supplier", "manual").in("supplier_sku", skus);
  // admin_hidden comes from the admin-panel migration; fall back if it
  // hasn't been applied yet so this sync never loses its no-op check.
  let { data: existingRows, error: existingErr } = await selectExisting(`${PROD_COLS}, admin_hidden`);
  if (existingErr && /admin_hidden/.test(existingErr.message || "")) {
    ({ data: existingRows } = await selectExisting(PROD_COLS));
  }
  const existingBySku = new Map((existingRows || []).map((r) => [r.supplier_sku, r]));

  let upserted = 0;
  let skipped = 0;
  let unchanged = 0;

  // Produk ber-stock_mode stock_qty (app premium) yang BARU dibuat atau stock_qty-nya
  // NULL: isi stok awal dari kolom STOK ✏️ Sheet (bukan NULL — NULL membuat hitung ulang
  // jam-an mengosongkan kolom itu dan stok awal hilang).
  const needStock = stockInitSkus(items, existingBySku, stockModeBySlug);
  const stockInit = needStock.length ? await initialStocks(supabase, needStock).catch(() => new Map()) : new Map();
  const stockWritten = new Set();

  // Which slugs' is_available is owned by someone other than sheet-sync.
  // Sourced from games.stock_mode now that the owner manages the catalog
  // from the sheet — one less place to edit when she adds a new app
  // premium / saldo-driven game.
  //
  //   saldo_driven : Apps Script recompute from iTunes/Xbox/Gifter balance
  //   stock_qty    : Apps Script recompute from per-SKU STOK ✏️ count
  //   uniplay      : UniPlay sync owns the field
  //
  // Writing is_available here for any of them would stomp a NO back to YES
  // between hourly recomputes and let out-of-stock items be bought.
  const EXTERNAL_IS_AVAILABLE_MODES = new Set(["saldo_driven", "stock_qty", "uniplay"]);
  const isExternallyManaged = (slug) =>
    EXTERNAL_IS_AVAILABLE_MODES.has(stockModeBySlug.get(slug));

  for (const item of items) {
    const game_id = gameBySlug.get(item.game_slug);
    // Pricelist Heart dikelola di admin panel (heart_price_set), bukan dari sheet.
    // Joki Sky (supplier 'joki-sky') dikelola tabel jsky_* / sinkron bayangan, juga bukan dari sheet ini.
    if (!game_id || item.game_slug === "heart-sky-service" || item.game_slug === "joki-sky") {
      skipped++;
      continue;
    }

    const isSaldoDriven = isExternallyManaged(item.game_slug);
    const cur = existingBySku.get(item.supplier_sku);
    const isInsert = !cur;
    const next = {
      game_id,
      name: item.name,
      price_idr: item.price_idr,
      cost_idr: item.cost_idr,
      supplier: "manual",
      supplier_sku: item.supplier_sku,
      price_vip_idr: item.price_vip_idr ?? null, // VIP rate swap (NULL = sama dengan price_idr)
      // Real in-game $ (sky-via-gift only, from SKY GIFT!B) — web uses it to
      // check gifter capacity instead of total ÷ rate. Only written when the
      // sheet sends it so other games keep NULL.
      ...(item.usd != null ? { usd_price: Number(item.usd) } : {}),
      // Sky event window from INTERNAL > EVENT RILIS (Apps Script v24+).
      // Only written when the sheet sends it: if Apps Script couldn't open
      // INTERNAL it sends nothing, and we must not wipe the stored dates.
      ...(item.event_start ? { event_start: item.event_start } : {}),
      ...(item.event_end ? { event_end: item.event_end } : {}),
      // is_available only when the game isn't saldo-driven. For saldo-driven
      // games the Apps Script stock recompute owns the field exclusively.
      // Admin panel "Tampil di web" off (products.admin_hidden) always wins;
      // a DB trigger enforces it too, this just avoids a write every cycle.
      ...(isSaldoDriven
        ? {}
        : { is_available: cur?.admin_hidden ? false : item.available !== false }),
      sort_order: Number(item.row_index) || 0, // urut sesuai baris sheet (Apps Script kirim row_index)
      // category rule (#25):
      //   INSERT (new row): seed from Apps Script if it sent one, else NULL.
      //     Owner can still edit later via update_product_category RPC.
      //   UPDATE (existing row): never touched here — owner manages it from
      //     PRODUK UNIPLAY / PRODUK MANUAL tabs in LPH, and writing it would
      //     silently clear her edits on every /pullsheet.
      ...(isInsert && item.kategori_sheet ? { category: item.kategori_sheet } : {}),
      ...(needStock.includes(item.supplier_sku) ? { stock_qty: stockInit.get(item.supplier_sku)?.qty ?? 0 } : {}),
    };

    // Skip write if nothing user-visible changed. Normalise types since
    // PostgREST may hand back numeric strings for bigint columns. Category
    // is not in the comparison — on UPDATE it's omitted from `next` so the
    // DB value is left alone; on INSERT there is no `cur` to compare and
    // we fall through. is_available is only compared when sheet-sync owns
    // it (non-saldo-driven); saldo-driven games have next.is_available ===
    // undefined, so skip the field-level check.
    const availMatches = next.is_available === undefined
      ? true
      : !!cur?.is_available === !!next.is_available;
    if (
      cur &&
      next.stock_qty === undefined &&
      cur.game_id === next.game_id &&
      cur.name === next.name &&
      Number(cur.price_idr) === Number(next.price_idr) &&
      Number(cur.cost_idr || 0) === Number(next.cost_idr || 0) &&
      (cur.price_vip_idr == null ? null : Number(cur.price_vip_idr)) === (next.price_vip_idr == null ? null : Number(next.price_vip_idr)) &&
      availMatches &&
      (next.usd_price === undefined || Number(cur.usd_price || 0) === Number(next.usd_price)) &&
      (next.event_start === undefined || sameTs(cur.event_start, next.event_start)) &&
      (next.event_end === undefined || sameTs(cur.event_end, next.event_end)) &&
      Number(cur.sort_order || 0) === Number(next.sort_order || 0)
    ) {
      unchanged++;
      continue;
    }

    const { error } = await supabase
      .from("products")
      .upsert(next, { onConflict: "supplier,supplier_sku", ignoreDuplicates: false });

    if (error) {
      console.error(`Product upsert error [${item.supplier_sku}]:`, error.message);
      skipped++;
    } else {
      upserted++;
      if (next.stock_qty !== undefined) stockWritten.add(item.supplier_sku);
    }
  }

  if (stockWritten.size) await markPendingApplied(supabase, new Map([...stockInit].filter(([sku]) => stockWritten.has(sku))));
  if (stockWritten.size) console.log(`📦 stok awal app: ${[...stockWritten].map((k) => `${k}=${stockInit.get(k)?.qty ?? 0}`).join(", ")}`);

  // Mark manual products that disappeared from Sheet as unavailable.
  // Scoped to games that THIS sync actually touched AND whose is_available
  // is sheet-owned (stock_mode='unlimited'). Externally-managed games
  // (saldo_driven / stock_qty / uniplay) keep their is_available untouched
  // here so an hourly recompute's NO never flips back to YES.
  const seenSkus = new Set(items.map((i) => i.supplier_sku));
  const syncedGameIds = new Set(
    items
      .filter((i) => !isExternallyManaged(i.game_slug))
      .map((i) => gameBySlug.get(i.game_slug))
      .filter(Boolean),
  );
  let deactivated = 0;
  if (syncedGameIds.size > 0) {
    const { data: allManual } = await supabase
      .from("products")
      .select("id, supplier_sku, game_id")
      .eq("supplier", "manual")
      .in("game_id", [...syncedGameIds]);
    for (const p of allManual || []) {
      if (!seenSkus.has(p.supplier_sku)) {
        await supabase.from("products").update({ is_available: false }).eq("id", p.id);
        deactivated++;
      }
    }
  }

  console.log(`📊 Sheet pull: ${upserted} upserted, ${unchanged} unchanged, ${skipped} skipped, ${deactivated} deactivated`);

  // Nudge SYNC WEB.gs to re-run STOK MANUAL OTOMATIS so saldo-driven /
  // stock-driven games pick up any price/qty changes we just pulled. Fire
  // and forget — the hourly cron still covers us if this call fails.
  pokeStockRecompute("sheet-sync:pull").catch(() => {});

  return { success: true, upserted, unchanged, skipped, deactivated };
}

// ─────────────────────────────────────────────
// Fire-and-forget: tell SYNC WEB.gs to recompute manual stock right now,
// bypassing the hourly cron. Called after pushOrderToSheet succeeds with
// status 'done' and after pullPricelist completes — so saldo/stock-driven
// games reflect decrements within seconds instead of up to an hour.
//
// Contract agreed with CCH:
//   POST APPS_SCRIPT_URL
//   body: {action: "recompute_stock", key: APPS_SCRIPT_SECRET, source: "..."}
//   → {success: true|false, message: "..."}
//   success=false when another recompute is already running (safe to retry).
//
// 30-second debounce prevents hammering when orders arrive back-to-back;
// recompute itself takes 5–15s on the Apps Script side so one call covers
// everything flipped in that window.
// ─────────────────────────────────────────────
let lastRecomputePokeTs = 0;
const RECOMPUTE_POKE_DEBOUNCE_MS = 30_000;

export async function pokeStockRecompute(source) {
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) return;
  // Intentionally NOT gating on DOKU_IS_PRODUCTION: the trigger already
  // decremented products.stock_qty in the DB regardless of DOKU env, so
  // the sheet MUST follow to stay consistent. pushOrderToSheet keeps its
  // sandbox guard because ORDER WEB is a financial book; stock is
  // operational and always needs to track the DB.
  const now = Date.now();
  if (now - lastRecomputePokeTs < RECOMPUTE_POKE_DEBOUNCE_MS) {
    console.log(`📦 stock-recompute debounced (${source})`);
    return;
  }
  lastRecomputePokeTs = now;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "recompute_stock", key: APPS_SCRIPT_SECRET, source }),
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      console.warn(`📦 stock-recompute poke not-ok (${source}):`, data?.message || `HTTP ${res.status}`);
    } else {
      console.log(`📦 stock-recompute poked (${source}): ${data.message || "ok"}`);
    }
  } catch (e) {
    console.warn(`📦 stock-recompute poke failed (${source}):`, e?.message || e);
  }
}

// No. WA untuk sheet: hanya angka dan "+", maks 20 karakter; kosong → null.
export function sheetPhone(raw) {
  const t = String(raw == null ? "" : raw).replace(/[^0-9+]/g, "").slice(0, 20);
  return t || null;
}

// ─────────────────────────────────────────────
// Upsert 1 order to ORDER WEB tab (Apps Script tab bukan HARIAN lagi — Nov 2026)
// Idempotent per order_code: insert kalau belum ada, kalau sudah ada hanya
// update STATUS + FEE. Panggil di tiap status change (paid, fulfilling, done,
// refunded, failed, cancelled). Status pending_payment / expired diabaikan
// sheet-side kalau belum pernah tercatat.
//
// JANGAN kirim custom_data / email customer — modal/USD/laba dihitung
// di sheet via ARRAYFORMULA matching game_slug + product_name ke PRODUK /
// KATALOG WEB. Pengecualian (permintaan owner 21/12/2026): no. WA pembeli dikirim
// sebagai `phone` → ORDER WEB kolom AB → tab ORDER BY WEBSITE di INTERNAL, supaya
// admin bisa menghubungi pembeli dari sheet.
// ─────────────────────────────────────────────
// Order Heart TIDAK ditulis ke ORDER WEB (modalnya = upah worker, dibukukan
// lewat tab HEART WEB — Tahap D). Tanpa ini laba Heart terhitung = total.
// Order manual (order_source 'manual') juga TIDAK ke ORDER WEB: ditulis ke
// INTERNAL › ORDER BY MANUAL lewat pushManualOrderToSheet (src/manual-order.js).
// Modal level-order (tanpa product_id; Joki MLBB boost): order_cost_ledger.cost_idr
// (UNIQUE per order; RLS tanpa akses anon/auth — orders sengaja TIDAK punya kolom
// cost_idr supaya modal tidak bocor ke pembeli). null = tidak diketahui.
export async function orderLevelCostIdr(order, sb = supabase) {
  if (!order?.id) return null;
  try {
    const { data } = await sb.from("order_cost_ledger").select("cost_idr").eq("order_id", order.id).maybeSingle();
    const c = Number(data?.cost_idr);
    return Number.isFinite(c) && c > 0 ? Math.round(c) : null;
  } catch (e) {
    console.warn(`order_cost_ledger lookup failed [${order?.order_code}]:`, e.message);
    return null;
  }
}

export function shouldPushOrderToSheet(order) {
  return !isHeartOrder(order) && !isJokiOrder(order) && !isManualOrder(order);
}

// Pembungkus: catat status yang sudah sampai ke sheet (order_sheet_sync) supaya
// src/sheet-resync.js bisa mengulang push yang gagal. Status dicatat dari potret SEBELUM
// push: kalau status berubah di tengah jalan, job akan mengirim sekali lagi (aman, upsert).
export async function pushOrderToSheet(orderInput) {
  let snap = null;
  try {
    if (orderInput?.id || orderInput?.order_code) {
      const q = supabase.from("orders").select("id, status");
      const { data } = await (orderInput.id ? q.eq("id", orderInput.id) : q.eq("order_code", orderInput.order_code)).maybeSingle();
      snap = data || null;
    }
  } catch { snap = null; }
  const r = await pushOrderToSheetRaw(orderInput);
  if (r?.success && snap?.id && snap.status) await markSheetSynced(snap.id, snap.status);
  return r;
}

async function pushOrderToSheetRaw(orderInput) {
  if (orderInput && isHeartOrder(orderInput)) return { success: true, skipped: "heart" };
  // Joki Sky TIDAK ke ORDER WEB (modal = upah worker, dibukukan lewat tab JOKI WEB — Tahap B/D).
  if (orderInput && isJokiOrder(orderInput)) return { success: true, skipped: "joki" };
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) return { success: false };

  // Authoritative re-fetch of the row — fixes #33. Callers used to pass
  // whatever object they had on hand (full row from .select("*"), or a
  // slimmer shape from an .update().select(...) with an explicit column
  // list), and in some paths payment_method / doku_channel / total_idr
  // arrived undefined. The store_fee_idr computation silently resolved
  // to 0 for those pushes, so QRIS orders landed in ORDER WEB with
  // fee=0 and overstated laba. DB is the single source of truth here —
  // the push is always best-effort "echo the current row" anyway.
  let order = null;
  if (orderInput?.id) {
    const { data } = await supabase.from("orders").select("*").eq("id", orderInput.id).maybeSingle();
    order = data;
  } else if (orderInput?.order_code) {
    const { data } = await supabase.from("orders").select("*").eq("order_code", orderInput.order_code).maybeSingle();
    order = data;
  }
  if (!order) {
    // Fallback: trust the caller's object (nothing to re-fetch by).
    // Logs loudly so a regression that strips id+order_code is visible.
    console.warn(`[sheet-sync] pushOrderToSheet: could not re-fetch order, falling back to passed-in object (code=${orderInput?.order_code || "?"})`);
    order = orderInput || {};
  }

  if (isManualOrder(order)) return pushManualOrderToSheet(order);
  if (!shouldPushOrderToSheet(order)) return { success: true, skipped: isJokiOrder(order) ? "joki" : "heart" };

  if (!ANY_GATEWAY_IS_PRODUCTION) {
    console.log(`📊 Sheet push SKIPPED for ${order.order_code} (both gateways sandbox — not a real order)`);
    return { success: true, skipped: "sandbox" };
  }

  // Modal (cost per unit × qty) — pulled from DB rather than sheet-side
  // ARRAYFORMULA match. For UniPlay orders the sheet-side lookup was
  // reading 0 because denoms rotate and the KATALOG WEB tab lags
  // behind, inflating laba. DB cost_idr is the source of truth; sheet
  // trusts this field over its own derivation for any row that carries
  // a non-null value. Joki MLBB boost orders (product_id = null) carry
  // their modal in order_cost_ledger.cost_idr — see orderLevelCostIdr().
  // sky-via-gift: modal = USD gift × the picked gifter's rate, which the
  // sheet derives itself (ORDER WEB U×V). The product's generic cost_idr
  // ignores which gifter sent it, so don't override P for gift orders.
  let costIdrTotal = null;
  if (order.game_slug === "joki-mlbb" || !order.product_id) {
    costIdrTotal = await orderLevelCostIdr(order);
    if (costIdrTotal == null && order.game_slug === "joki-mlbb") {
      console.warn(`[sheet-sync] joki-mlbb ${order.order_code}: modal tidak ada di order_cost_ledger`);
    }
  }
  // Robux USN dari stok sendiri: modal = alokasi FIFO lot stok panel (robux_stock_allocations),
  // bukan harga adstore. Dikirim juga sebagai modal_override_idr.
  const ownStockModal = await ownStockModalIdr(order);
  if (ownStockModal != null) costIdrTotal = ownStockModal;
  if (costIdrTotal == null && order.product_id && order.game_slug !== "sky-via-gift") {
    try {
      const { data: prod } = await supabase
        .from("products")
        .select("cost_idr")
        .eq("id", order.product_id)
        .maybeSingle();
      if (prod && typeof prod.cost_idr === "number") {
        costIdrTotal = prod.cost_idr * (Number(order.qty) || 1);
      }
    } catch (e) {
      console.warn(`cost_idr lookup failed [${order.order_code}]:`, e.message);
    }
  }

  // DITERIMA (uang yang benar-benar masuk) = H TOTAL − I FEE di ORDER WEB;
  // Apps Script menulis I = fee_idr + store_fee_idr (tanpa clamp) dan HITUNG
  // memakai H − I sebagai DITERIMA. Semua aturan ada di src/money.js:
  //   iPaymu QRIS 0,5%/0,7% · QRIS GoPay 0/0,7% (merchant-absorbed);
  //   VA/retail/DOKU → admin_fee_idr (fee_idr); PayPal → USD sebelum fee
  //   PayPal × 17.000 (owner 14/12/2026). Untuk PayPal store_fee_idr bisa
  //   NEGATIF (kurs 17.000 > 15.500) supaya H − I = DITERIMA tepat.
  const isQrisGopay = (order.payment_method || "").toLowerCase() === "qris_gopay";
  const feeIdr = Number(order.admin_fee_idr) || 0;
  const pm = (order.payment_method || "").toLowerCase();
  const paypalSettings = pm === "paypal" && !(Number(order.payment_meta?.usd_base) > 0)
    ? await loadPaypalFeeSettings(supabase)
    : {};
  // Keranjang (cart) QRIS GoPay: fee MDR dihitung SEKALI dari total keranjang lalu dibagi
  // ke tiap baris sesuai total barisnya (jumlah bagian = fee keranjang, tepat). Gagal baca
  // baris lain → aturan per baris di money.js (tier tetap dari total keranjang).
  let cartStoreFee;
  if (order.cart_id && isQrisGopay) {
    const cartRows = await loadCartRows(supabase, order.cart_id, "id, cart_index, total_idr");
    if (cartRows && cartRows.length === Number(order.cart_size)) {
      cartStoreFee = cartFeeShares(cartRows, (t) => storeAbsorbedFeeIdr({ payment_method: "qris_gopay", total_idr: t })).get(order.id);
    }
  }
  const diterimaIdr = receivedIdr(order, paypalSettings, cartStoreFee == null ? {} : { storeFeeIdr: cartStoreFee });
  const storeFeeIdr = (Number(order.total_idr) || 0) - feeIdr - diterimaIdr;

  const body = {
    action: "upsert_order",
    key: APPS_SCRIPT_SECRET,
    order: {
      order_code: order.order_code,
      game_slug: order.game_slug,
      product_name: order.product_name,
      qty: Number(order.qty) || 1,
      subtotal_idr: Number(order.subtotal_idr) || 0,
      voucher_discount_idr: Number(order.voucher_discount_idr) || 0,
      total_idr: Number(order.total_idr) || 0,
      // DOKU/iPaymu acquiring fee passed to buyer. For QRIS this is 0
      // (buyer pays no extra) — the merchant-absorbed cut is in
      // store_fee_idr below so laba = total_idr − cost − fee_idr −
      // store_fee_idr stays accurate across channels.
      fee_idr: Number(order.admin_fee_idr) || 0,
      // Merchant-absorbed fee (QRIS MDR) / PayPal kurs adjustment, so
      // that TOTAL − (fee_idr + store_fee_idr) = diterima_idr.
      store_fee_idr: storeFeeIdr,
      // Informational (Apps Script versi sekarang mengabaikan key ini).
      diterima_idr: diterimaIdr,
      // Modal × qty from DB; null for rows where no product_id exists
      // (joki-mlbb boost etc.) — sheet falls back to its ARRAYFORMULA
      // lookup in that case.
      cost_idr: costIdrTotal,
      // Robux USN (owner 21/12/2026): sumber kirim + modal stok sendiri. Apps Script lama
      // mengabaikan key ini; ORDER WEB perlu memakai modal_override_idr bila terisi.
      ...(order.game_slug === "roblox-username" && order.payment_meta?.fulfil_source ? {
        fulfil_source: order.payment_meta.fulfil_source,
        modal_override_idr: ownStockModal,
      } : {}),
      // Sheet METODE column = "<method> / <channel>": QRIS GoPay shows
      // as a single readable label.
      payment_method: isQrisGopay ? "QRIS GoPay" : (order.payment_method || "doku"),
      payment_channel: isQrisGopay ? null : (order.payment_channel || null),
      status: order.status || "done",
      paid_at: order.paid_at || order.fulfilled_at || order.created_at,
      // Hanya untuk sky-via-gift — admin pilih gifter saat mark done via Telegram.
      // Apps Script menulis ini ke ORDER WEB kolom T (GIFTER).
      gifter_code: order.custom_data?.gifter_code || null,
      // Sky-via-gift schedule — ISO timestamps written to the ORDER WEB sheet
      // so admin can see "estimasi kirim" alongside the row. CCH needs to add
      // FRIEND_ADDED_AT + SCHEDULED_SEND_AT columns (after T/GIFTER) and the
      // upsert_order handler needs to write them. Null for non-gift orders.
      friend_added_at: order.friend_added_at || null,
      scheduled_send_at: order.scheduled_send_at || null,
      // No. WA pembeli → ORDER WEB kolom AB (NO. TELP). Apps Script lama mengabaikan key ini.
      phone: sheetPhone(order.phone),
      // CCH 11/12: info gift untuk tab ADD LIST di INTERNAL (ORDER WEB Y/Z/AA).
      // Hanya dikirim untuk order gift; Apps Script skip kalau key tidak ada.
      // 22/12: order "sudah berteman" tidak punya friend code tetapi nama Sky tetap dikirim.
      // Kursi Sharing Member tidak masuk ADD LIST: friend code-nya untuk lead, bukan gifter.
      ...(!isSharingMember(order) && (order.custom_data?.friend_code || (order.game_slug === "sky-via-gift" && order.custom_data?.buyer_name)) ? {
        buyer_name: order.custom_data?.buyer_name || null,
        friend_code: order.custom_data?.friend_code || null,
        addon_friendship: !!order.custom_data?.addon_friendship_opened,
      } : {}),
    },
  };

  try {
    const res = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "follow",
    });
    const data = await res.json();
    if (data.error) {
      console.error(`Sheet upsert error [${order.order_code}]:`, data.error);
      return { success: false, message: data.error };
    }
    const tag = data.action === "inserted"
      ? `row ${data.row} · modal ${data.modal ?? "?"} · laba ${data.laba ?? "?"}`
      : data.action === "updated"
      ? `row ${data.row} → ${data.status}`
      : data.action === "skipped"
      ? `skipped (${data.status})`
      : "ok";
    console.log(`📊 Sheet upsert ${order.order_code}: ${tag}`);
    // Warn kalau modal null (berarti PRODUK/KATALOG WEB ga cocok nama/slug-nya)
    if (data.action === "inserted" && (data.modal === null || data.modal === "" || data.modal === undefined)) {
      console.warn(`⚠️  ${order.order_code}: modal kosong — product_name "${order.product_name}" ga match di sheet`);
    }
    return { success: true, ...data };
  } catch (e) {
    console.error(`Sheet upsert network error [${order.order_code}]:`, e.message);
    return { success: false, message: e.message };
  }
}

// ─────────────────────────────────────────────
// Fetch daftar gifter dari Apps Script — dipakai Telegram bot buat tombol
// "Pilih Gifter" saat admin fulfill order sky-via-gift.
// Return: { gifters: [{name, sisa_usd, rate_idr}], count, fetched_at } | null
// ─────────────────────────────────────────────
export async function fetchGifters() {
  if (!APPS_SCRIPT_URL || !APPS_SCRIPT_SECRET) return null;
  const url = `${APPS_SCRIPT_URL}?action=gifters&key=${encodeURIComponent(APPS_SCRIPT_SECRET)}`;
  try {
    const res = await fetch(url, { redirect: "follow" });
    const data = await res.json();
    if (data.error) { console.error("Gifters fetch error:", data.error); return null; }
    return data;
  } catch (e) {
    console.error("Gifters fetch network error:", e.message);
    return null;
  }
}

// ─────────────────────────────────────────────
// Poller: pull pricelist on schedule
// ─────────────────────────────────────────────
const PULL_INTERVAL_MS = Number(process.env.SHEET_PULL_INTERVAL_MS || 5 * 60 * 1000);

export function startSheetPoller() {
  if (!APPS_SCRIPT_URL) {
    console.warn("⚠️  Sheet poller NOT started — APPS_SCRIPT_URL missing");
    return;
  }
  console.log(`📊 Sheet pricelist poller started — every ${PULL_INTERVAL_MS / 1000}s`);

  // Initial pull immediately
  pullPricelist().catch((e) => console.error("Initial sheet pull error:", e));

  // Then recurring
  setInterval(() => {
    pullPricelist().catch((e) => console.error("Scheduled sheet pull error:", e));
  }, PULL_INTERVAL_MS);
}
