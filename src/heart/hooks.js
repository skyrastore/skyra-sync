// ═══════════════════════════════════════════════════════════
// Hook "order dibayar" → router Heart (Tahap A).
// Dipanggil dari confirmPaid (manual / auto-gopay / Telegram lewat ORDER_ACTIONS)
// dan dari poller (wallet & jalur lain yang langsung paid). Idempoten: router
// hanya meng-assign heart_orders 'waiting' tanpa worker (guard atomik di
// assignOne). Bila router sedang jalan, dicoba lagi sekali; cron 5 menit
// tetap jadi cadangan. Tanpa HEART_ENABLED=true tidak melakukan apa pun.
// ═══════════════════════════════════════════════════════════

import { heartEnabled, heartShadow } from "./enabled.js";

export const HEART_SLUG = "heart-sky-service";
export const isHeartOrder = (o) => !!o && (o.supplier === "heart" || o.game_slug === HEART_SLUG);

export async function kickHeartRouter(order, label = "paid", { retryMs = 4000 } = {}) {
  if (!heartEnabled() || heartShadow() || !isHeartOrder(order)) return null;
  try {
    const A = await import("./actions.js");
    const r = await A.runRouter({ label: `router:${label}` });
    if (r?.data?.skipped && retryMs > 0) {
      setTimeout(() => {
        A.runRouter({ label: `router:${label}:retry` }).catch((e) => console.warn("[heart] router retry gagal:", e?.message || e));
      }, retryMs).unref?.();
    }
    return r;
  } catch (e) {
    console.warn(`[heart] router (${label}) gagal:`, e?.message || e);
    import("./actions.js").then((A) => A.logHeartError("router", label, order?.id, e)).catch(() => {});
    return null;
  }
}
