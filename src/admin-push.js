// ═══════════════════════════════════════════════════════════
// Notif HP admin (Web Push) — order baru PAID.
//
// Dipanggil dari notifyPaid() (telegram.js), satu-satunya titik yang
// dilewati SEMUA jalur paid: auto-GoPay, konfirmasi panel/Telegram,
// webhook PayPal/iPaymu (lewat poller). Hanya kiriman PERTAMA per order:
// kolom orders.admin_push_sent_at diklaim atomik (update … is null), jadi
// poller + panel yang balapan tidak mengirim dua kali.
//
// Env (VPS): VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
// (mis. mailto:seinaaru@gmail.com). Kosong → push dimatikan diam-diam.
// Isi notif: kode, produk, nominal. TIDAK ada modal/laba.
// ═══════════════════════════════════════════════════════════

import webpush from "web-push";
import { supabase } from "./supabase.js";

let configured = null;
function ready() {
  if (configured !== null) return configured;
  const pub = process.env.VAPID_PUBLIC_KEY;
  const priv = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@skyra.id";
  if (!pub || !priv) {
    configured = false;
    return configured;
  }
  try {
    webpush.setVapidDetails(subject, pub, priv);
    configured = true;
  } catch (e) {
    console.warn("[push] VAPID tidak valid:", e?.message || e);
    configured = false;
  }
  return configured;
}

const fmtIDR = (n) => "Rp" + Math.round(Number(n || 0)).toLocaleString("id-ID");

export function buildPaidPayload(order) {
  const code = String(order.order_code || "");
  const short = code.slice(-6);
  const product = [order.game_name, order.product_name].filter(Boolean).join(" — ") || order.game_slug || "Order";
  const total = Number(order.total_idr || 0);
  const method = String(order.payment_method || "").toUpperCase().replace("_", " ");
  return {
    title: `💰 Order PAID ${short}`,
    body: `${product} · ${fmtIDR(total)}${method ? ` · ${method}` : ""}`,
    url: `/admin/order?code=${encodeURIComponent(code)}`,
    tag: `paid-${code}`,
  };
}

// Kirim ke semua langganan; 404/410 → langganan dihapus.
export async function sendToAll(payload, deps = {}) {
  const db = deps.supabase || supabase;
  const send = deps.send || ((sub, body) => webpush.sendNotification(sub, body, { TTL: 3600, urgency: "high" }));
  const { data: subs, error } = await db.from("admin_push_subscriptions").select("id, endpoint, p256dh, auth");
  if (error) {
    console.warn("[push] baca langganan gagal:", error.message);
    return { sent: 0, removed: 0 };
  }
  let sent = 0;
  let removed = 0;
  const body = JSON.stringify(payload);
  for (const s of subs || []) {
    try {
      await send({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, body);
      sent++;
    } catch (e) {
      const code = e?.statusCode;
      if (code === 404 || code === 410) {
        await db.from("admin_push_subscriptions").delete().eq("id", s.id);
        removed++;
      } else {
        console.warn(`[push] kirim gagal (${code || "?"}):`, e?.body || e?.message || e);
      }
    }
  }
  if (sent || removed) {
    await db
      .from("admin_push_subscriptions")
      .update({ last_success_at: new Date().toISOString() })
      .in("id", (subs || []).map((s) => s.id));
  }
  return { sent, removed };
}

// Klaim atomik lalu kirim. Aman dipanggil berkali-kali.
export async function pushPaidOnce(order, deps = {}) {
  if (!order?.id) return { skipped: "no-order" };
  // Order manual (panel) tidak pernah memicu notif HP (keputusan owner 13/12).
  if (order.order_source === "manual") return { skipped: "manual" };
  if (!deps.force && !ready()) return { skipped: "no-vapid" };
  const db = deps.supabase || supabase;
  const { data: claimed, error } = await db
    .from("orders")
    .update({ admin_push_sent_at: new Date().toISOString() })
    .eq("id", order.id)
    .is("admin_push_sent_at", null)
    .select("id")
    .maybeSingle();
  if (error) {
    console.warn("[push] klaim gagal:", error.message);
    return { skipped: "claim-error" };
  }
  if (!claimed) return { skipped: "already" };
  return sendToAll(buildPaidPayload(order), deps);
}

export async function sendTestPush(deps = {}) {
  if (!deps.force && !ready()) return { skipped: "no-vapid", sent: 0, removed: 0 };
  return sendToAll(
    { title: "🔔 Notif Skyra Admin aktif", body: "Order PAID baru akan muncul seperti ini.", url: "/admin", tag: "skyra-test" },
    deps,
  );
}

// Notif HP untuk peringatan penting (src/admin-alerts.js).
export async function pushAlert(payload, deps = {}) {
  if (!deps.force && !ready()) return { skipped: "no-vapid", sent: 0, removed: 0 };
  return sendToAll(payload, deps);
}

export function _resetForTests() {
  configured = null;
}
