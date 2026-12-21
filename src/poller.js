// ═══════════════════════════════════════════════════════════
// Order Poller
// - Polls Supabase for new orders (notify Telegram)
// - Polls for status='paid' orders → auto-fulfill
// - Interval: POLL_INTERVAL_MS (default 5000ms)
// ═══════════════════════════════════════════════════════════

import { sendRobuxStockAlerts } from "./robux-stock.js";
import { kickHeartRouter } from "./heart/hooks.js";
import { kickJokiRouter } from "./joki/hooks.js";
import { supabase } from "./supabase.js";
import { fulfillOrder, recheckUniPlayOrder } from "./fulfill.js";
import { notifyNewOrder, notifyPaid, notifyFulfilled, notifyFailed, notifyAdmin } from "./telegram.js";
import { pushOrderToSheet, pokeStockRecompute } from "./sheet-sync.js";
import { cartSchemaState } from "./cart.js";

const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 5000);

// UniPlay fulfilment status polling — runs on its own cadence because
// checkOrder is a signed, rate-limited call and we only need it once
// every couple of minutes. A separate `fulfilling_at` cursor on the
// order row is what we poll against.
const FULFILLING_POLL_INTERVAL_MS = Number(process.env.FULFILLING_POLL_INTERVAL_MS || 120_000);
const FULFILLING_STUCK_THRESHOLD_MS = Number(process.env.FULFILLING_STUCK_THRESHOLD_MS || 60 * 60 * 1000);
// At-most-once alert per order so a stuck row doesn't page the owner on
// every two-minute tick. Reset only on terminal transition.
const stuckAlertedOrders = new Set();

// Prevent double-processing within the same tick
const inflight = new Set();

// In-process guard against the overlapping-tick race inside a single
// process (a slow Telegram call > POLL_INTERVAL_MS lets setInterval fire
// again before orders.tg_pending_notified_at is stamped). DB is the
// cross-restart source of truth; this is just a fast-path cache.
const pendingNotified = new Set();

// Note: no paidNotified Set. The paid poller must not short-circuit on
// prior notification — a fulfillOrder failure that didn't flip status
// would then park the order in 'paid' forever. tg_paid_notified_at is
// read inside the loop to decide whether to re-notify, but the DB query
// never filters on it. See #30 review for the full argument.

// Track last notification cutoff so we don't re-announce old orders on restart
let lastSeenCreatedAt = new Date().toISOString();

async function pollNewPendingOrders() {
  // Keranjang (cart): satu keranjang = SATU kartu, diumumkan lewat baris pertamanya
  // (notifyNewOrder menandai semua baris keranjang). Baris lain tidak ikut diambil, jadi
  // tidak bisa memenuhi limit(20) dan menahan order lain. Cek kolom gagal → putaran dilewati.
  const cartState = await cartSchemaState(supabase);
  if (cartState === "unknown") return;
  let q = supabase
    .from("orders")
    .select("*")
    .eq("status", "pending_payment")
    // Order Saldo (wallet) dibuat pending_payment sesaat lalu langsung paid oleh web →
    // jangan kirim kartu "pending" sementara ke Telegram.
    .neq("payment_method", "wallet")
    .is("tg_pending_notified_at", null)
    // gte (bukan gt): order dengan created_at SAMA dengan penanda terakhir (baris-baris
    // keranjang, dua checkout di milidetik yang sama) tidak boleh terlewat. Yang sudah
    // diumumkan tersaring oleh tg_pending_notified_at + pendingNotified.
    .gte("created_at", lastSeenCreatedAt);
  if (cartState === "ready") q = q.or("cart_id.is.null,cart_index.eq.1");
  const { data, error } = await q.order("created_at", { ascending: true }).limit(20);

  if (error) {
    console.error("Poll pending error:", error);
    return;
  }
  if (!data?.length) return;

  // Penanda hanya maju selama belum ada kartu yang gagal di putaran ini (data urut naik),
  // supaya order yang gagal diumumkan tidak tertinggal di belakang penanda.
  let canAdvance = true;
  for (const order of data) {
    if (pendingNotified.has(order.id)) continue;
    if (String(order.payment_method || "").toLowerCase() === "wallet") continue;
    // Claim BEFORE await so an overlapping tick sees the id and skips.
    pendingNotified.add(order.id);

    try {
      // notifyNewOrder stamps tg_pending_notified_at + tg_message_id on
      // success, so a pm2 restart no longer re-sends the card (#30).
      await notifyNewOrder(order);
      if (canAdvance && order.created_at > lastSeenCreatedAt) lastSeenCreatedAt = order.created_at;
    } catch (e) {
      console.error("notifyNewOrder error:", e);
      // Release so the next tick retries — admin shouldn't miss an order
      // because of one transient Telegram timeout.
      pendingNotified.delete(order.id);
      canAdvance = false;
    }
  }
}

async function pollPaidOrders() {
  // No filter on tg_paid_notified_at: the notification stamp is used
  // only to gate the notifyPaid+sheet-insert step inside the loop,
  // not to decide whether this order is still work to do. If an earlier
  // fulfillOrder call failed without flipping status, the order is
  // still 'paid' and must be retried — exactly the regression #30's
  // first cut caused (UniPlay order stuck in paid forever).
  //
  // Manual orders: if tg_paid_notified_at is set and status is still
  // 'paid', admin owns the row (Telegram Mark DONE/FAILED). We skip
  // without doing anything — no re-notify, no fulfillment attempt.
  const { data, error } = await supabase
    .from("orders")
    .select("id, order_code, supplier, tg_paid_notified_at")
    .eq("status", "paid")
    // Exclude manual orders that were already announced. Manual orders can
    // sit in 'paid' for days (Sky gift preorders waiting for an event); if
    // they stayed in this query, 10+ of them would fill the limit and new
    // paid orders would never be notified or fulfilled.
    .or("tg_paid_notified_at.is.null,supplier.not.in.(manual,lapakgaming,heart,joki-sky)")
    .order("paid_at", { ascending: true })
    .limit(10);

  if (error) {
    console.error("Poll paid error:", error);
    return;
  }
  if (!data?.length) return;

  for (const o of data) {
    if (inflight.has(o.id)) continue;

    const isHeart = o.supplier === "heart";
    // Joki Sky: dikerjakan worker Joki (router Joki, Tahap B), TIDAK PERNAH fulfillOrder.
    const isJoki = o.supplier === "joki-sky";
    const isManual = o.supplier === "manual" || o.supplier === "lapakgaming" || isHeart || isJoki;
    const alreadyNotified = !!o.tg_paid_notified_at;

    // Manual order already announced to admin: nothing for the poller
    // to do. Leave it for Telegram.
    if (isManual && alreadyNotified) continue;

    inflight.add(o.id);

    (async () => {
      try {
        const { data: fullOrder } = await supabase.from("orders").select("*").eq("id", o.id).single();
        if (!fullOrder) return;

        if (!alreadyNotified) {
          // notifyPaid stamps tg_paid_notified_at on success.
          await notifyPaid(fullOrder);
          await pushOrderToSheet(fullOrder); // insert awal — nanti di-update ke done/failed
        }

        if (isHeart) {
          // Heart: dikerjakan worker lewat router Heart (idempoten), bukan fulfillOrder.
          await kickHeartRouter(fullOrder, "poller");
          return;
        }
        if (isJoki) {
          // Joki Sky: router Joki (idempoten; no-op bila JOKI_ENABLED != true / mode bayangan / order lama).
          await kickJokiRouter(fullOrder, "poller");
          return;
        }
        if (isManual) {
          console.log(`Order ${o.order_code} queued for manual (admin via Telegram)`);
          return;
        }

        const result = await fulfillOrder(o.id);

        const { data: finalOrder } = await supabase.from("orders").select("*").eq("id", o.id).single();
        if (!finalOrder) return;

        if (result.success && finalOrder.status === "done") {
          await notifyFulfilled(finalOrder);
          await pushOrderToSheet(finalOrder); // auto-fulfilled done → sheet
          pokeStockRecompute(`poller:done:${finalOrder.order_code}`).catch(() => {});
        } else if (finalOrder.status === "failed") {
          await notifyFailed(finalOrder, result.message);
          await pushOrderToSheet(finalOrder); // failed → sheet (biar laba = 0)
        }
        // else: still 'paid' (fulfillment deferred/rate-limited/transient
        // error). The row stays visible to the next tick, and this time
        // notifyPaid is skipped because tg_paid_notified_at is set.
      } catch (e) {
        console.error(`Fulfill ${o.order_code} error:`, e);
      } finally {
        inflight.delete(o.id);
      }
    })();
  }
}

// Poll orders in status='fulfilling' and ask UniPlay what the real state
// is. Terminal transitions flip the row and fire the Telegram card +
// sheet write; still-in-flight orders older than FULFILLING_STUCK_
// THRESHOLD_MS get a one-shot owner alert.
async function pollFulfillingOrders() {
  const { data, error } = await supabase
    .from("orders")
    .select("id, order_code, supplier, uniplay_order_id, fulfilling_at, product_name")
    .eq("status", "fulfilling")
    .eq("supplier", "uniplay")
    .not("uniplay_order_id", "is", null)
    .order("fulfilling_at", { ascending: true })
    .limit(10);

  if (error) {
    console.error("Poll fulfilling error:", error);
    return;
  }
  if (!data?.length) return;

  for (const row of data) {
    try {
      const result = await recheckUniPlayOrder(row.id);
      if (!result.success) continue;

      if (result.terminal === "done") {
        await supabase
          .from("orders")
          .update({ status: "done", fulfilled_at: new Date().toISOString() })
          .eq("id", row.id)
          .eq("status", "fulfilling");
        const { data: fresh } = await supabase.from("orders").select("*").eq("id", row.id).single();
        if (fresh) {
          await notifyFulfilled(fresh);
          await pushOrderToSheet(fresh);
          pokeStockRecompute(`poller:recheck-done:${fresh.order_code}`).catch(() => {});
        }
        stuckAlertedOrders.delete(row.id);
      } else if (result.terminal === "failed" || result.terminal === "refunded") {
        const label = result.terminal === "refunded" ? "refunded" : "failed";
        await supabase
          .from("orders")
          .update({ status: "failed" })
          .eq("id", row.id)
          .eq("status", "fulfilling");
        const { data: fresh } = await supabase.from("orders").select("*").eq("id", row.id).single();
        if (fresh) {
          await notifyFailed(fresh, `UniPlay ${label}: ${result.reason || "no reason"}`);
          await pushOrderToSheet(fresh);
        }
        stuckAlertedOrders.delete(row.id);
      } else if (!stuckAlertedOrders.has(row.id) && row.fulfilling_at) {
        const stuckForMs = Date.now() - new Date(row.fulfilling_at).getTime();
        if (stuckForMs > FULFILLING_STUCK_THRESHOLD_MS) {
          const minutes = Math.round(stuckForMs / 60_000);
          await notifyAdmin(
            `⏳ <b>UniPlay stuck</b>\n\n` +
              `Order: <code>${row.order_code}</code>\n` +
              `Product: ${row.product_name || "(none)"}\n` +
              `UniPlay id: <code>${row.uniplay_order_id}</code>\n` +
              `Stuck for: <b>${minutes} min</b>\n\n` +
              `Recheck returned no terminal status. Check the UniPlay dashboard.`,
          );
          stuckAlertedOrders.add(row.id);
        }
      }
    } catch (e) {
      console.error(`Recheck ${row.order_code} error:`, e);
    }
  }
}

// Owner 12/12/2026: Telegram only announces PAID orders — the
// "ORDER BARU (nunggu pembayaran)" card filled the chat with orders that
// were never paid. Manual payments (PayPal/Wise/QRIS GoPay) are confirmed
// from the admin panel tab "Menunggu bayar" or /confirm. Set
// TG_NOTIFY_PENDING=true to bring the pending cards back.
const NOTIFY_PENDING = String(process.env.TG_NOTIFY_PENDING || "").toLowerCase() === "true";

async function tick() {
  await Promise.allSettled([NOTIFY_PENDING ? pollNewPendingOrders() : Promise.resolve(), pollPaidOrders(), sendRobuxStockAlerts()]);
}

async function fulfillingTick() {
  await pollFulfillingOrders().catch((e) => console.error("Fulfilling poll error:", e));
}

export function startPoller() {
  console.log(`🔄 Order poller started — interval ${POLL_INTERVAL_MS}ms`);
  setInterval(() => {
    tick().catch((e) => console.error("Poll tick error:", e));
  }, POLL_INTERVAL_MS);
  console.log(`🔎 UniPlay fulfilling recheck started — interval ${FULFILLING_POLL_INTERVAL_MS}ms`);
  setInterval(() => {
    fulfillingTick().catch((e) => console.error("Fulfilling tick error:", e));
  }, FULFILLING_POLL_INTERVAL_MS);
}

// Untuk tes (test/cart-poller.test.js).
export const _pollNewPendingOrders = pollNewPendingOrders;
export function _setLastSeenForTest(iso) {
  lastSeenCreatedAt = iso;
  pendingNotified.clear();
}
