// ═══════════════════════════════════════════════════════════
// Order Fulfillment Engine
// - Called per order dengan status='paid'
// - Routes ke UniPlay API (via uniplay.js) atau skip (manual supplier)
// - Updates order status: fulfilling → done / failed
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";
import { inquiryPayment, confirmPayment, checkOrder, getDTU, getVoucher, getPPOB } from "./uniplay.js";
import { resolveUniplayItem } from "./uniplay-resolver.js";
import { notifyAdmin } from "./telegram.js";
import { collectedPerUnitIdr } from "./money.js";
import { pickResultCode } from "./result-code.js";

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
  // UniPlay only honors one live access token at a time; two parallel
  // category calls would each refresh it and race, so fetch them
  // sequentially. The mutex inside uniplay.js also serializes these
  // on its own, but the explicit sequential await keeps the intent
  // clear to anyone reading this file.
  const dtu = await getDTU().catch(() => []);
  const voucher = await getVoucher().catch(() => []);
  const ppob = await getPPOB().catch(() => []);
  catalogCache.dtu = dtu;
  catalogCache.voucher = voucher;
  catalogCache.ppob = ppob;
  catalogCache.at = Date.now();
  return catalogCache;
}

// Resolve fresh (entitasId, denomId) from UniPlay API using the stored
// stable SKU. Delegates the catalog-lookup pipeline to
// uniplay-resolver.js so fulfilment, pre-pay inquiry and the audit
// script share the same code and the same ambiguity rules.
async function resolveUniplayIds(order) {
  let override = null;
  if (order.game_id) {
    const { data: game } = await supabase
      .from("games")
      .select("uniplay_name_override")
      .eq("id", order.game_id)
      .single();
    override = game?.uniplay_name_override || null;
  }

  const { dtu, voucher, ppob } = await getUniplayCatalog();
  const result = resolveUniplayItem({
    supplierSku: order.supplier_sku,
    uniplayNameOverride: override,
    catalogItems: [...dtu, ...voucher, ...ppob],
  });

  if (!result.ok) {
    return { error: result.error, attempts: result.attempts, ambiguous: result.ambiguous };
  }

  const { item, denom, matchedVia, attempts } = result;
  const entitasId = item.id ?? item.entitas_id ?? item.entitasId;
  if (!entitasId || !denom.id) {
    return { error: `Missing entitas_id or denom.id in UniPlay response for ${item.name}`, attempts };
  }

  return {
    entitasId,
    denomId: denom.id,
    itemName: item.name,
    denomName: denom.package,
    denomPrice: Number(denom.price || 0),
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
  // Sudah pernah direfund → jangan pernah beli ke supplier lagi (callback replay / revive).
  if (order.refunded_at) {
    // Keluarkan dari antrean poller (kalau tidak, dicoba terus tiap siklus).
    await supabase.from("orders").update({ status: "failed" }).eq("id", orderId).eq("status", "paid");
    await appendLog(orderId, { action: "skip_refunded", note: "Order sudah direfund — tidak dibeli ke supplier" });
    return { success: false, message: "Order already refunded — not fulfilling" };
  }

  // Manual supplier: DON'T auto-transition to fulfilling. Keep status='paid'
  // so Telegram notifyPaid shows DONE/PROCESSING buttons for admin to action.
  if (order.supplier === "manual" || order.supplier === "lapakgaming" || order.supplier === "heart" || order.supplier === "joki-sky" || order.game_slug === "joki-sky") {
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
      ambiguous: resolved.ambiguous || false,
    });
    await markFailed(order.id, `resolve IDs: ${resolved.error}`);
    return { success: false, message: resolved.error };
  }
  const { entitasId, denomId, denomPrice, itemName, denomName, matchedVia, attempts } = resolved;
  await appendLog(order.id, {
    action: "resolved_ids",
    entitasId,
    denomId,
    matchedVia,
    attempts,
  });

  // ─── Price safety guard ───
  // Refuse to fulfil if UniPlay's current cost (denom.price) exceeds
  // what the buyer actually paid per unit: total_idr after voucher, minus
  // the buyer-paid admin fee / QRIS GoPay unique code, ÷ qty
  // (collectedPerUnitIdr). Comparing against product_price_idr (pre-
  // discount) let a voucher turn a loss order into a "pass".
  const sellPrice = collectedPerUnitIdr(order);
  if (denomPrice > sellPrice) {
    const msg = `UniPlay cost Rp ${denomPrice.toLocaleString("id-ID")} > sell price Rp ${sellPrice.toLocaleString("id-ID")}`;
    await appendLog(order.id, {
      action: "price_guard_block",
      denomPrice,
      sellPrice,
      itemName,
      denomName,
    });
    await markFailed(order.id, `price guard: ${msg}`);
    try {
      await notifyAdmin(
        `💸 <b>Modal UniPlay > harga jual</b>\n\n` +
          `Order: <code>${order.order_code}</code>\n` +
          `Produk: ${order.product_name || denomName}\n` +
          `Modal UniPlay: <b>Rp ${denomPrice.toLocaleString("id-ID")}</b>\n` +
          `Harga jual: <b>Rp ${sellPrice.toLocaleString("id-ID")}</b>\n\n` +
          `Order di-set failed. Naikin markup di sheet atau cek harga UniPlay.`,
        {},
        {
          kind: "price_guard",
          level: "important",
          orderCode: order.order_code || null,
          // Panel/notif HP: tanpa angka modal (admin tidak melihat modal).
          panelText:
            `💸 Modal UniPlay > harga jual\n` +
            `Order: ${order.order_code}\n` +
            `Produk: ${order.product_name || denomName}\n` +
            `Harga jual: Rp ${sellPrice.toLocaleString("id-ID")}\n` +
            `Order di-set failed. Naikin markup di sheet atau cek harga UniPlay.`,
        },
      );
    } catch (e) {
      console.error("notifyAdmin price-guard failed:", e?.message || e);
    }
    return { success: false, message: msg };
  }

  // Extract user_id / server_id dari custom_data
  const userId = String(order.custom_data?.user_id || order.custom_data?.userId || "");
  const serverId = String(
    order.custom_data?.server_id || order.custom_data?.serverId || order.custom_data?.zone_id || ""
  );

  // Produk voucher (kode redeem: Roblox gift card, Steam Wallet, Google Play, dll) tidak
  // punya User ID — halaman game-nya memang tanpa kolom akun. UniPlay menerima user_id
  // kosong untuk kategori voucher; kalau ditolak, inquiry gagal SEBELUM saldo terpotong.
  const isVoucherGame = String(order.game_slug || "").startsWith("voucher-");
  if (!userId && !isVoucherGame) {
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

  // ─── Step 2.5: Capture the supplier result code + short reference.
  // UniPlay returns the usable artifact (20-digit PLN token OR a voucher
  // redeem code) in the same `trx_resp_voucher_code` field; the name is
  // historical. Store it as a generic result_code with a result_type tag
  // so the /order/[code] card can render the right title and copy. Keep
  // the old pln_token keys populated for PLN so older callers keep working.
  // trx_number is UniPlay's short reference (e.g. "UPFPADW"); we save it to
  // orders.supplier_ref and show that as the Reference ID.
  let resultCode = pickResultCode(confirmInfo);
  // Voucher: UniPlay kadang belum menyertakan kodenya di jawaban confirm-payment
  // (order pertama 16/12: status done tanpa kode, padahal kodenya ada di dashboard).
  // Tanyakan ulang lewat check-order beberapa kali; kalau tetap tidak ada, kabari admin
  // supaya kodenya diambil manual dari dashboard supplier — jangan diam-diam "selesai".
  if (!resultCode && isVoucherGame && uniplayOrderId) {
    for (let i = 0; i < VOUCHER_CODE_RETRIES && !resultCode; i++) {
      await sleep(VOUCHER_CODE_RETRY_MS);
      try {
        const chk = await checkOrder(uniplayOrderId);
        resultCode = pickResultCode(chk.info);
        await appendLog(order.id, { action: "voucher_code_check", attempt: i + 1, found: !!resultCode, keys: Object.keys(chk.info || {}) });
      } catch (err) {
        await appendLog(order.id, { action: "voucher_code_check", attempt: i + 1, found: false, error: err.message });
      }
    }
    if (!resultCode) {
      try {
        await notifyAdmin(
          `⚠️ <b>Kode voucher belum terbaca</b>\nOrder: <code>${order.order_code}</code>\nProduk: ${order.product_name || denomName}\n` +
          `Supplier sudah memproses (ref ${confirmInfo.trx_number || "?"}), tapi kodenya tidak ada di jawaban. ` +
          `Ambil kodenya dari dashboard supplier (Riwayat Transaksi) dan kirim ke pembeli.`,
        );
      } catch (e) {
        console.error("notifyAdmin voucher-code failed:", e?.message || e);
      }
    }
  }
  const resultCustomerName = confirmInfo.username || null;
  const supplierRef =
    confirmInfo.trx_number ||
    confirmInfo.trxNumber ||
    null;

  let resultType = null;
  if (order.game_slug === "ppob-token-pln") resultType = "pln_token";
  else if ((order.game_slug || "").startsWith("voucher-")) resultType = "voucher_code";

  const doneUpdate = {
    status: "done",
    uniplay_order_id: uniplayOrderId,
    fulfilled_at: new Date().toISOString(),
  };
  if (supplierRef) doneUpdate.supplier_ref = supplierRef;

  if (resultCode) {
    // Preserve any customer-supplied custom_data by merging, not overwriting.
    const { data: curOrder } = await supabase
      .from("orders")
      .select("custom_data")
      .eq("id", order.id)
      .single();
    const nextCustom = {
      ...(curOrder?.custom_data || {}),
      result_code: resultCode,
    };
    if (resultType) nextCustom.result_type = resultType;
    if (resultCustomerName) nextCustom.result_customer_name = resultCustomerName;
    // Backward compat: keep PLN-specific keys so any older reader paths
    // that only look at pln_token keep rendering.
    if (resultType === "pln_token") {
      nextCustom.pln_token = resultCode;
      nextCustom.pln_customer_name = resultCustomerName;
    }
    doneUpdate.custom_data = nextCustom;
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
const VOUCHER_CODE_RETRIES = 4;
const VOUCHER_CODE_RETRY_MS = Number(process.env.VOUCHER_CODE_RETRY_MS || 2500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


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
