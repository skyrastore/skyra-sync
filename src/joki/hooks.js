// ═══════════════════════════════════════════════════════════
// Joki (Sky) — pagar order (pola src/heart/hooks.js).
// Order Joki (supplier 'joki-sky' / game 'joki-sky', termasuk order lama hasil
// migrasi JKS-…) dikelola sistem Joki (jsky_*), BUKAN jalur order umum:
// tidak di-fulfill poller/fulfillOrder, tidak ditulis ke ORDER WEB, tidak bisa
// DONE/FAILED/Retry/Proses/Refund dari kartu Telegram / panel order umum.
// ═══════════════════════════════════════════════════════════
import { jokiEnabled, jokiShadow } from "./enabled.js";
export { jokiEnabled };

export const JOKI_SLUG = "joki-sky";
export const JOKI_SUPPLIER = "joki-sky";
export const JOKI_ONLY_MSG = "Order Joki Sky diatur dari menu Joki";
export const JOKI_PRODUCT_MSG = "Produk Joki Sky diatur dari menu Joki";

export const isJokiOrder = (o) => !!o && (o.supplier === JOKI_SUPPLIER || o.game_slug === JOKI_SLUG);
/** Order lama hasil migrasi sheet Joki (bukan order web baru). */
export const isLegacyJokiOrder = (o) => isJokiOrder(o) && !!(o.custom_data && o.custom_data.legacy_record_id);
/**
 * Konfirmasi bayar umum (Telegram "Udah Bayar" / panel) untuk order Joki:
 * order lama hasil migrasi SELALU ditolak (status lama = sheet), order web baru
 * hanya bila JOKI_ENABLED=true dan BUKAN mode bayangan (router Joki menangani setelahnya).
 */
export const jokiConfirmBlocked = (o, env = process.env) => isJokiOrder(o) && (isLegacyJokiOrder(o) || !jokiEnabled(env) || jokiShadow(env));

/**
 * Hook "order dibayar" → router Joki (pola kickHeartRouter). Dipanggil dari confirmPaid
 * (manual / auto-gopay / panel) dan poller. Idempoten: router hanya meng-assign
 * jsky_orders 'waiting' tanpa worker (guard atomik). Cron 5 menit tetap cadangan.
 * Tanpa JOKI_ENABLED=true, saat mode bayangan, atau order lama hasil migrasi → tidak apa-apa.
 */
export async function kickJokiRouter(order, label = "paid", { retryMs = 4000 } = {}) {
  if (!jokiEnabled() || jokiShadow() || !isJokiOrder(order) || isLegacyJokiOrder(order)) return null;
  try {
    const A = await import("./actions.js");
    const r = await A.runRouter({ label: `router:${label}` });
    if (r?.data?.skipped && retryMs > 0) {
      setTimeout(() => {
        A.runRouter({ label: `router:${label}:retry` }).catch((e) => console.warn("[joki] router retry gagal:", e?.message || e));
      }, retryMs).unref?.();
    }
    return r;
  } catch (e) {
    console.warn(`[joki] router (${label}) gagal:`, e?.message || e);
    import("./actions.js").then((A) => A.logJokiError("router", label, order?.id, e)).catch(() => {});
    return null;
  }
}
