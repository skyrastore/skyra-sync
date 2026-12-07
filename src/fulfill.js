// ═══════════════════════════════════════════════════════════
// Order Fulfillment Engine
// - Called per order dengan status='paid'
// - Routes ke UniPlay API (via uniplay.js) atau skip (manual supplier)
// - Updates order status: fulfilling → done / failed
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";
import { inquiryPayment, confirmPayment, checkOrder, getDTU, getVoucher, getPPOB } from "./uniplay.js";

const PINCODE = process.env.UNIPLAY_PINCODE;

// ─────────────────────────────────────────────
// Short-lived catalog cache (30s) — reduces UniPlay calls
// if multiple orders arrive back-to-back
// ─────────────────────────────────────────────
const CACHE_TTL_MS = 30_000;
const catalogCache = { dtu: null, voucher: null, ppob: null, at: 0 };

async function getUniplayCatalog() {
  if (catalogCache.dtu && Date.now() - catalogCache.at < CACHE_TTL_MS) {
    return catalogCache;
  }
  const [dtu, voucher, ppob] = await Promise.all([
    getDTU().catch(() => []),
    getVoucher().catch(() => []),
    getPPOB().catch(() => []),
  ]);
  catalogCache.dtu = dtu;
  catalogCache.voucher = voucher;
  catalogCache.ppob = ppob;
  catalogCache.at = Date.now();
  return catalogCache;
}

// Simple slug helper — must MATCH sync.js slugify() output exactly
function slugify(str) {
  return String(str).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
}

// Country/region/edition suffixes that UniPlay occasionally drops or swaps
// between catalog syncs ("Mobile Legends: Bang Bang - ID" ↔ "Indonesia",
// "PUBG Mobile - Global" ↔ "Global edition", etc). Resolver strips these
// from both sides when the exact slug lookup misses so a catalog rename
// no longer breaks every order for that game. Order is longest-first so
// the longer suffix matches before its substring (e.g. "all-bind" wins
// over "bind").
const COUNTRY_SUFFIXES = [
  "all-bind", "non-bind", "bind",
  "exc-id-my-ph-ru-sg-tr",
  "indonesia", "malaysia", "thailand", "philippines", "russia", "turkey", "singapore",
  "global", "garena", "sea",
  "id", "my", "ph", "ru", "tr", "sg", "th",
];

function stripCountrySuffix(slug) {
  for (const suf of COUNTRY_SUFFIXES) {
    if (slug.endsWith(`-${suf}`)) {
      return slug.slice(0, -(suf.length + 1));
    }
  }
  return slug;
}

// Build a catalog with slug keys + a stripped-suffix fallback index so
// rename-tolerant lookup is one hash check, not a scan per order.
function buildCatalogIndex(allItems) {
  const bySlug = new Map();
  const byStripped = new Map();
  for (const item of allItems) {
    const s = slugify(item.name);
    bySlug.set(s, item);
    const stripped = stripCountrySuffix(s);
    if (stripped !== s && !byStripped.has(stripped)) {
      byStripped.set(stripped, item);
    }
  }
  return { bySlug, byStripped };
}

// Resolve fresh (entitasId, denomId) from UniPlay API using stored stable SKU
// stable sku format: slugify(game_name) + "--" + slugify(denom_name).
//
// Lookup strategy (first hit wins):
//   1. games.uniplay_name_override — admin escape hatch when neither
//      of the automatic matches land.
//   2. Exact slug match of stored supplier_sku's game part.
//   3. Stripped-country-suffix match on either side.
// Every attempt is reported on the order so fulfil_log says exactly
// which branch rescued (or failed) the lookup.
async function resolveUniplayIds(order) {
  if (!order.supplier_sku?.includes("--")) {
    return { error: `supplier_sku missing "--" separator: ${order.supplier_sku}` };
  }

  const [gameSlug, denomSlug] = order.supplier_sku.split("--");
  const { dtu, voucher, ppob } = await getUniplayCatalog();
  const allItems = [...dtu, ...voucher, ...ppob];
  const { bySlug, byStripped } = buildCatalogIndex(allItems);

  const attempts = [];
  let item = null;
  let matchedVia = null;

  // 1. Admin override — read it now rather than carry on the order so a fix
  // ships without new order rows.
  if (order.game_id) {
    const { data: game } = await supabase
      .from("games")
      .select("uniplay_name_override")
      .eq("id", order.game_id)
      .single();
    const override = game?.uniplay_name_override;
    if (override) {
      const overrideSlug = slugify(override);
      attempts.push({ strategy: "override", slug: overrideSlug });
      item = bySlug.get(overrideSlug) || null;
      if (item) matchedVia = "override";
    }
  }

  // 2. Exact slug match
  if (!item) {
    attempts.push({ strategy: "exact", slug: gameSlug });
    item = bySlug.get(gameSlug) || null;
    if (item) matchedVia = "exact";
  }

  // 3. Stripped-country-suffix match: try stripping each side
  if (!item) {
    const stripped = stripCountrySuffix(gameSlug);
    if (stripped !== gameSlug) {
      attempts.push({ strategy: "strip-order", slug: stripped });
      item = bySlug.get(stripped) || byStripped.get(stripped) || null;
      if (item) matchedVia = "strip-order";
    }
  }
  if (!item) {
    attempts.push({ strategy: "strip-catalog", slug: gameSlug });
    item = byStripped.get(gameSlug) || null;
    if (item) matchedVia = "strip-catalog";
  }

  if (!item) {
    return {
      error: `Game not found in UniPlay catalog: ${gameSlug} (tried ${attempts.length} strategies)`,
      attempts,
    };
  }

  const denom = (item.denom || []).find((d) => slugify(d.package) === denomSlug);
  if (!denom) {
    return {
      error: `Denom not found: ${denomSlug} in ${item.name}`,
      attempts: [...attempts, { strategy: "denom", slug: denomSlug, matchedGame: item.name, matchedVia }],
    };
  }

  const entitasId = item.id ?? item.entitas_id ?? item.entitasId;
  if (!entitasId || !denom.id) {
    return { error: `Missing entitas_id or denom.id in UniPlay response for ${item.name}` };
  }

  return {
    entitasId,
    denomId: denom.id,
    itemName: item.name,
    denomName: denom.package,
    matchedVia,
    attempts,
  };
}

/**
 * Append a log entry to order.fulfill_log
 */
async function appendLog(orderId, entry) {
  const { data: current } = await supabase
    .from("orders")
    .select("fulfill_log")
    .eq("id", orderId)
    .single();
  const log = Array.isArray(current?.fulfill_log) ? current.fulfill_log : [];
  log.push({ at: new Date().toISOString(), ...entry });
  await supabase.from("orders").update({ fulfill_log: log }).eq("id", orderId);
}

/**
 * Main entrypoint: fulfill an order by id
 * @returns {Promise<{success: boolean, message: string, uniplayOrderId?: string}>}
 */
export async function fulfillOrder(orderId) {
  // ─── Fetch latest order state ───
  const { data: order, error } = await supabase
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .single();

  if (error || !order) {
    return { success: false, message: `Order not found: ${orderId}` };
  }

  if (order.status !== "paid") {
    return {
      success: false,
      message: `Order status is '${order.status}', only 'paid' can be fulfilled`,
    };
  }

  // Manual supplier: DON'T auto-transition to fulfilling. Keep status='paid'
  // so Telegram notifyPaid shows DONE/PROCESSING buttons for admin to action.
  if (order.supplier === "manual" || order.supplier === "lapakgaming") {
    await appendLog(orderId, {
      action: "manual_queue",
      note: "Manual supplier — waiting for admin Telegram action",
    });
    return {
      success: true,
      manual: true,
      message: `Manual (${order.supplier}) — admin action needed`,
    };
  }

  // Auto suppliers (uniplay): lock paid → fulfilling before calling API
  const { error: lockErr } = await supabase
    .from("orders")
    .update({
      status: "fulfilling",
      fulfilling_at: new Date().toISOString(),
      fulfill_attempts: (order.fulfill_attempts || 0) + 1,
    })
    .eq("id", orderId)
    .eq("status", "paid");

  if (lockErr) {
    return { success: false, message: `Lock failed: ${lockErr.message}` };
  }

  await appendLog(orderId, { action: "fulfilling_start", supplier: order.supplier });

  if (order.supplier === "uniplay") {
    return await fulfillUniPlay(order);
  }

  // Unknown supplier
  await markFailed(orderId, `Unknown supplier: ${order.supplier}`);
  return { success: false, message: `Unknown supplier: ${order.supplier}` };
}

// ─────────────────────────────────────────────
// UniPlay fulfillment
// ─────────────────────────────────────────────
async function fulfillUniPlay(order) {
  if (!PINCODE) {
    await markFailed(order.id, "UNIPLAY_PINCODE not set in env");
    return { success: false, message: "UNIPLAY_PINCODE not set" };
  }

  if (!order.supplier_sku) {
    await markFailed(order.id, "supplier_sku missing in order");
    return { success: false, message: "supplier_sku missing" };
  }

  // ─── Resolve FRESH entitasId + denomId from UniPlay API ───
  // (UniPlay rotates these tokens per call, can't cache)
  const resolved = await resolveUniplayIds(order);
  if (resolved.error) {
    await appendLog(order.id, {
      action: "resolve_failed",
      reason: resolved.error,
      attempts: resolved.attempts || [],
    });
    await markFailed(order.id, `resolve IDs: ${resolved.error}`);
    return { success: false, message: resolved.error };
  }
  const { entitasId, denomId, matchedVia, attempts } = resolved;
  await appendLog(order.id, {
    action: "resolved_ids",
    entitasId,
    denomId,
    matchedVia,
    attempts,
  });

  // Extract user_id / server_id dari custom_data
  const userId = String(order.custom_data?.user_id || order.custom_data?.userId || "");
  const serverId = String(
    order.custom_data?.server_id || order.custom_data?.serverId || order.custom_data?.zone_id || ""
  );

  if (!userId) {
    await markFailed(order.id, "custom_data.user_id missing");
    return { success: false, message: "user_id missing in custom_data" };
  }

  // ─── Step 1: inquiry-payment (verify user + lock price) ───
  let inquiryId;
  try {
    const inquiry = await inquiryPayment({
      entitasId,
      denomId,
      userId,
      serverId,
    });
    inquiryId = inquiry.inquiryId;
    await supabase
      .from("orders")
      .update({ uniplay_inquiry_id: inquiryId })
      .eq("id", order.id);
    await appendLog(order.id, {
      action: "inquiry_success",
      inquiryId,
      info: inquiry.info,
    });
  } catch (err) {
    await markFailed(order.id, `inquiry-payment failed: ${err.message}`);
    return { success: false, message: `inquiry failed: ${err.message}` };
  }

  // ─── Step 2: confirm-payment (actually fulfill, deduct saldo) ───
  let uniplayOrderId;
  let confirmInfo = {};
  try {
    const confirm = await confirmPayment({ inquiryId, pincode: PINCODE });
    uniplayOrderId = confirm.orderId;
    confirmInfo = confirm.info || {};
    await appendLog(order.id, {
      action: "confirm_success",
      uniplayOrderId,
      info: confirmInfo,
    });
  } catch (err) {
    // Payment confirm failed — order mungkin tetep ter-charge, perlu cek manual
    await appendLog(order.id, {
      action: "confirm_failed",
      error: err.message,
      note: "DOUBLE-CHECK saldo & UniPlay dashboard — mungkin ter-charge tapi response fail",
    });
    await markFailed(order.id, `confirm-payment failed: ${err.message}`);
    return { success: false, message: `confirm failed: ${err.message}` };
  }

  // ─── Step 2.5: Token PLN — tangkap kode token dari response ───
  // UniPlay docs (26 Nov 2026 reply) said trxRespVoucherCode carries the
  // 20-digit token for PLN prepaid. The /api/orders/[code] page will render
  // it in a highlighted card so the customer can copy it after paying.
  // Key name can arrive in snake / camel / all-lowercase — cover all three.
  const plnToken =
    confirmInfo.trx_resp_voucher_code ||
    confirmInfo.trxRespVoucherCode ||
    confirmInfo.trx_resp_vouchercode ||
    null;
  const plnCustomerName = confirmInfo.username || null;

  const doneUpdate = {
    status: "done",
    uniplay_order_id: uniplayOrderId,
    fulfilled_at: new Date().toISOString(),
  };

  if (plnToken) {
    // Preserve any customer-supplied custom_data by merging, not overwriting.
    const { data: curOrder } = await supabase
      .from("orders")
      .select("custom_data")
      .eq("id", order.id)
      .single();
    doneUpdate.custom_data = {
      ...(curOrder?.custom_data || {}),
      pln_token: plnToken,
      pln_customer_name: plnCustomerName,
    };
  }

  // ─── Step 3: mark done ───
  await supabase
    .from("orders")
    .update(doneUpdate)
    .eq("id", order.id);

  await appendLog(order.id, { action: "fulfilled", uniplayOrderId });

  return {
    success: true,
    message: `UniPlay fulfilled: ${uniplayOrderId}`,
    uniplayOrderId,
  };
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────
async function markFailed(orderId, reason) {
  await supabase
    .from("orders")
    .update({ status: "failed" })
    .eq("id", orderId);
  await appendLog(orderId, { action: "failed", reason });
}

// Map a UniPlay order_info payload to a Skyra terminal status, or null
// if the order is still in-flight (UniPlay says pending / processing).
// UniPlay varies the shape across games — we look at the three fields
// the docs use most consistently: order_status / trx_status / status.
// Values are UPPER_CASE strings like "SUCCESS", "PENDING", "FAILED",
// "REFUNDED", "INVALID_USER_ID_OR_ADDITIONAL_ID".
export function mapUniPlayCheckStatus(info = {}) {
  const raw = String(
    info.order_status || info.trx_status || info.status || info.transaction_status || ""
  ).toUpperCase();
  if (!raw) return null;
  if (raw === "SUCCESS" || raw === "COMPLETED" || raw === "DONE" || raw === "DELIVERED") return "done";
  if (raw === "FAILED" || raw === "ERROR" || raw === "REJECTED" || raw.startsWith("INVALID_")) return "failed";
  if (raw === "REFUNDED" || raw === "REFUND") return "refunded";
  if (raw === "PENDING" || raw === "PROCESSING" || raw === "QUEUED" || raw === "INPROGRESS") return null;
  return null; // unknown → treat as in-flight, next poll tries again
}

/**
 * Re-check UniPlay order status (for pending orders). Returns:
 *   { success: true,  terminal: "done"|"failed"|"refunded"|null, info, reason? }
 *   { success: false, message }
 * The caller uses `terminal` to decide whether to flip order status
 * and page Telegram; null means UniPlay still has the order in-flight.
 */
export async function recheckUniPlayOrder(orderId) {
  const { data: order } = await supabase.from("orders").select("*").eq("id", orderId).single();
  if (!order?.uniplay_order_id) return { success: false, message: "No uniplay_order_id" };

  try {
    const result = await checkOrder(order.uniplay_order_id);
    const terminal = mapUniPlayCheckStatus(result.info);
    const reason = terminal === "failed"
      ? String(result.info?.order_status || result.info?.status || "FAILED")
      : undefined;
    await appendLog(orderId, { action: "recheck", terminal, reason, info: result.info });
    return { success: true, terminal, info: result.info, reason };
  } catch (err) {
    return { success: false, message: err.message };
  }
}
