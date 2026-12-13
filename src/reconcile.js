// ═══════════════════════════════════════════════════════════
// Daily UniPlay reconcile — fires at 23:00 WIB.
//
// What it does:
//   1. Count orders in Supabase where supplier=uniplay and the row
//      was created today (WIB).
//   2. Pull fresh UniPlay saldo (point balance) so the owner sees the
//      day's spend at a glance.
//   3. Flag anomalies it can detect without the UniPlay transaction
//      list (which the current client doesn't expose): orders stuck
//      in fulfilling, or in paid+supplier=uniplay with no
//      uniplay_order_id after >10 min — these are cases where a
//      fulfil attempt happened but the record of the UniPlay side
//      is missing.
//   4. Post the summary to the owner via telegram notifyAdmin.
//
// A full transaction-list reconcile (UniPlay side vs orders) is
// listed in the PR body as follow-up work once the client exposes
// a GetTransactionHistory call.
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";
import { notifyAdmin } from "./telegram.js";
import { getSaldo } from "./uniplay.js";

const WIB_OFFSET_MS = 7 * 3600 * 1000;

function nextWibTarget(hour) {
  // Next occurrence of `hour`:00:00 WIB in UTC epoch ms.
  const nowUtc = Date.now();
  const nowWib = new Date(nowUtc + WIB_OFFSET_MS);
  const targetWib = new Date(nowWib);
  targetWib.setUTCHours(hour, 0, 0, 0);
  let targetUtcMs = targetWib.getTime() - WIB_OFFSET_MS;
  if (targetUtcMs <= nowUtc) targetUtcMs += 24 * 3600 * 1000;
  return targetUtcMs;
}

function wibDayBoundsUtcIso() {
  // "Today in WIB" = the WIB calendar day the current moment lies in.
  // Convert its 00:00 and 24:00 boundaries back to UTC ISO strings for
  // Supabase comparisons.
  const nowWib = new Date(Date.now() + WIB_OFFSET_MS);
  const startWib = new Date(nowWib);
  startWib.setUTCHours(0, 0, 0, 0);
  const endWib = new Date(startWib.getTime() + 24 * 3600 * 1000);
  return {
    startIso: new Date(startWib.getTime() - WIB_OFFSET_MS).toISOString(),
    endIso: new Date(endWib.getTime() - WIB_OFFSET_MS).toISOString(),
  };
}

async function runReconcile() {
  console.log(`🧾 Reconcile start ${new Date().toISOString()}`);
  const { startIso, endIso } = wibDayBoundsUtcIso();

  const { data: todays, error } = await supabase
    .from("orders")
    .select("id, order_code, status, supplier, uniplay_order_id, fulfilling_at, created_at")
    .eq("supplier", "uniplay")
    .gte("created_at", startIso)
    .lt("created_at", endIso);

  if (error) {
    await notifyAdmin(`⚠️ Reconcile failed — Supabase query: ${error.message}`, {}, { kind: "reconcile", level: "important" });
    return;
  }

  const buckets = { done: 0, failed: 0, fulfilling: 0, paid: 0, pending: 0, other: 0 };
  const anomalies = [];
  const now = Date.now();
  for (const o of todays || []) {
    const s = o.status;
    if (s === "done") buckets.done++;
    else if (s === "failed") buckets.failed++;
    else if (s === "fulfilling") {
      buckets.fulfilling++;
      // fulfilling > 60 min is anomalous
      if (o.fulfilling_at && now - new Date(o.fulfilling_at).getTime() > 60 * 60 * 1000) {
        anomalies.push(`stuck fulfilling · ${o.order_code}`);
      }
    } else if (s === "paid") {
      buckets.paid++;
      // paid > 10 min with no uniplay_order_id means fulfil never fired
      const paidAge = now - new Date(o.created_at).getTime();
      if (!o.uniplay_order_id && paidAge > 10 * 60 * 1000) {
        anomalies.push(`paid without UniPlay id · ${o.order_code}`);
      }
    } else if (s === "pending_payment") buckets.pending++;
    else buckets.other++;
  }

  let saldoLine = "Saldo: (failed to read)";
  try {
    const saldo = await getSaldo();
    saldoLine = `Saldo: Rp ${Number(saldo).toLocaleString("id-ID")}`;
  } catch (e) {
    saldoLine = `Saldo: (error: ${String(e?.message || e).slice(0, 60)})`;
  }

  const summary =
    `🧾 <b>UniPlay reconcile — today (WIB)</b>\n\n` +
    `Total rows: <b>${(todays || []).length}</b>\n` +
    `  done: ${buckets.done}\n` +
    `  failed: ${buckets.failed}\n` +
    `  fulfilling: ${buckets.fulfilling}\n` +
    `  paid: ${buckets.paid}\n` +
    `  pending: ${buckets.pending}\n` +
    (buckets.other ? `  other: ${buckets.other}\n` : "") +
    `\n${saldoLine}\n` +
    (anomalies.length
      ? `\n<b>Anomalies (${anomalies.length}):</b>\n` + anomalies.slice(0, 10).map((a) => `• ${a}`).join("\n")
      : `\n<i>No anomalies detected.</i>`);

  await notifyAdmin(summary, {}, { kind: "reconcile", level: anomalies.length ? "important" : "info" });
  console.log(`🧾 Reconcile sent`);
}

export function startReconcile(hour = 23) {
  const scheduleNext = () => {
    const delay = nextWibTarget(hour) - Date.now();
    console.log(
      `🧾 Reconcile scheduled for ${new Date(Date.now() + delay).toISOString()} (WIB ${String(hour).padStart(2, "0")}:00, in ${Math.round(delay / 60000)} min)`,
    );
    setTimeout(() => {
      runReconcile()
        .catch((e) => console.error("Reconcile error:", e))
        .finally(scheduleNext);
    }, delay);
  };
  scheduleNext();
}
