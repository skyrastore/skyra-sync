// ═══════════════════════════════════════════════════════════
// Joki (Sky) — pagar order (pola src/heart/hooks.js).
// Order Joki (supplier 'joki-sky' / game 'joki-sky', termasuk order lama hasil
// migrasi JKS-…) dikelola sistem Joki (jsky_*), BUKAN jalur order umum:
// tidak di-fulfill poller/fulfillOrder, tidak ditulis ke ORDER WEB, tidak bisa
// DONE/FAILED/Retry/Proses/Refund dari kartu Telegram / panel order umum.
// ═══════════════════════════════════════════════════════════
export const JOKI_SLUG = "joki-sky";
export const JOKI_SUPPLIER = "joki-sky";
export const JOKI_ONLY_MSG = "Order Joki Sky diatur dari menu Joki";
export const JOKI_PRODUCT_MSG = "Produk Joki Sky diatur dari menu Joki";

export const isJokiOrder = (o) => !!o && (o.supplier === JOKI_SUPPLIER || o.game_slug === JOKI_SLUG);
/** Order lama hasil migrasi sheet Joki (bukan order web baru). */
export const isLegacyJokiOrder = (o) => isJokiOrder(o) && !!(o.custom_data && o.custom_data.legacy_record_id);
/** Flag VPS: sistem Joki baru aktif (Tahap B+). Default mati. */
export const jokiEnabled = (env = process.env) => String(env.JOKI_ENABLED || "").toLowerCase() === "true";
/**
 * Konfirmasi bayar umum (Telegram "Udah Bayar" / panel) untuk order Joki:
 * order lama hasil migrasi SELALU ditolak (status lama = sheet), order web baru
 * hanya bila JOKI_ENABLED=true (router Joki menangani setelahnya — Tahap B).
 */
export const jokiConfirmBlocked = (o, env = process.env) => isJokiOrder(o) && (isLegacyJokiOrder(o) || !jokiEnabled(env));
