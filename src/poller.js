// ═══════════════════════════════════════════════════════════
// Order Poller
// - Polls Supabase for new orders (notify Telegram)
// - Polls for status='paid' orders → auto-fulfill
// - Interval: POLL_INTERVAL_MS (default 5000ms)
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";
import { fulfillOrder, recheckUniPlayOrder } from "./fulfill.js";
import { notifyNewOrder, notifyPaid, notifyFulfilled, notifyFailed, notifyAdmin } from "./telegram.js";
import { pushOrderToSheet, pokeStockRecompute } from "./sheet-sync.js";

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

// Manual orders stay in 'paid' status until admin acts via Telegram button.
// Remember which have already been notified so we don't re-notify every tick.
const manualNotified = new Set();

// Same idea for pending_payment notifications. Without this, a slow Telegram
// API call (>POLL_INTERVAL_MS) lets setInterval fire the next tick while the
// first tick's notifyNewOrder is still awaiting — lastSeenCreatedAt hasn't
// been bumped yet, so the second tick re-fetches the same row and sends a
// duplicate "ORDER BARU" card to the admin (Hera reported this on
// SKY-20261202-39BE9E: two identical cards, same second).
const pendingNotified = new Set();

// Track last notification cutoff so we don't re-announce old orders on restart
let lastSeenCreatedAt = new Date().toISOString();

async function pollNewPendingOrders() {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("status", "pending_payment")
    .gt("created_at", lastSeenCreatedAt)
    .order("created_at", { ascending: true })
    .limit(20);

  if (error) {
    console.error("Poll pending error:", error);
    return;
  }
  if (!data?.length) return;

  for (const order of data) {
    if (pendingNotified.has(order.id)) continue;
    // Claim BEFORE await so an overlapping tick sees the id and skips.
    pendingNotified.add(order.id);

    try {
      await notifyNewOrder(order);
      if (order.created_at > lastSeenCreatedAt) lastSeenCreatedAt = order.created_at;
    } catch (e) {
      console.error("notifyNewOrder error:", e);
      // Release so the next tick retries — admin shouldn't miss an order
      // because of one transient Telegram timeout.
      pendingNotified.delete(order.id);
    }
  }
}

async function pollPaidOrders() {
  const { data, error } = await supabase
    .from("orders")
    .select("id, order_code, supplier")
    .eq("status", "paid")
    .order("paid_at", { ascending: true })
    .limit(5);

  if (error) {
    console.error("Poll paid error:", error);
    return;
  }
  if (!data?.length) return;

  for (const o of data) {
    if (inflight.has(o.id)) continue;

    const isManual = o.supplier === "manual" || o.supplier === "lapakgaming";
    // Manual order already notified → skip. Admin's Telegram action will
    // transition status away from 'paid'.
    if (isManual && manualNotified.has(o.id)) continue;

    inflight.add(o.id);

    (async () => {
      try {
        const { data: fullOrder } = await supabase.from("orders").select("*").eq("id", o.id).single();
        if (fullOrder) {
          await notifyPaid(fullOrder);
          await pushOrderToSheet(fullOrder); // insert awal — nanti di-update ke done/failed
        }

        if (isManual) {
          manualNotified.add(o.id);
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

async function tick() {
  await Promise.allSettled([pollNewPendingOrders(), pollPaidOrders()]);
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
