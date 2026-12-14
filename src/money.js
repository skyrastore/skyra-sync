// ═══════════════════════════════════════════════════════════
// Uang yang BENAR-BENAR diterima toko per order — satu sumber untuk
// ORDER WEB (sheet-sync.js), HEART WEB (heart/sheet.js), JOKI WEB
// (joki/sheet.js) dan guard modal UniPlay (fulfill.js).
//
// Aturan (owner, QC keuangan 14/12/2026):
//   • PayPal  → DITERIMA = round(USD sebelum fee PayPal × 17.000).
//               USD = payment_meta.usd_base (disimpan web sejak 14/12) ??
//               usd_total dikurangi fee pembeli: (usd_total − flat) / (1 + pct)
//               (settings paypal_fee_pct / paypal_fee_flat_usd, default 0,05 / 0,3).
//               Heart Sky / Joki Sky dihargai dalam USD pricelist TANPA fee PayPal
//               (usd_total = usd_base = USD pricelist) → usd_total dipakai apa adanya.
//   • iPaymu QRIS → total − ceil(total × 0,5%) (≤ Rp100.000) / 0,7% (> Rp100.000).
//   • QRIS GoPay  → total − (total > Rp100.000 ? ceil(0,7%) : 0).
//   • iPaymu VA/retail, DOKU, channel lain → total − admin_fee_idr (biaya yang
//     dibayar pembeli di atas harga, diteruskan ke gateway).
//   • Saldo (wallet) / Wise / manual → total.
// Angka QRIS sama dengan public.refund_fee_idr() di DB.
// ═══════════════════════════════════════════════════════════

export const PAYPAL_RATE_IDR = 17000;
export const PAYPAL_FEE_PCT_DEFAULT = 0.05;
export const PAYPAL_FEE_FLAT_USD_DEFAULT = 0.3;

const env = (k, d) => Number(process.env[k]) || d;
const IPAYMU_QRIS_FEE_PCT = env("IPAYMU_QRIS_FEE_PCT", 0.005);
const IPAYMU_QRIS_FEE_PCT_HIGH = env("IPAYMU_QRIS_FEE_PCT_HIGH", 0.007);
const IPAYMU_QRIS_TIER_IDR = env("IPAYMU_QRIS_TIER_IDR", 100000);
const QRIS_GOPAY_FEE_PCT = env("QRIS_GOPAY_FEE_PCT", 0.007);
const QRIS_GOPAY_FEE_TIER_IDR = env("QRIS_GOPAY_FEE_TIER_IDR", 100000);

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const method = (o) => String(o?.payment_method || "").toLowerCase();

export function isIpaymuQris(order) {
  return method(order) === "ipaymu" && /QRIS/i.test(String(order?.doku_channel || ""));
}

/** Fee yang DIPOTONG dari uang masuk tanpa dibayar pembeli (MDR QRIS). */
export function storeAbsorbedFeeIdr(order) {
  const total = Number(order?.total_idr) || 0;
  if (isIpaymuQris(order)) return Math.ceil(total * (total > IPAYMU_QRIS_TIER_IDR ? IPAYMU_QRIS_FEE_PCT_HIGH : IPAYMU_QRIS_FEE_PCT));
  if (method(order) === "qris_gopay") return total > QRIS_GOPAY_FEE_TIER_IDR ? Math.ceil(total * QRIS_GOPAY_FEE_PCT) : 0;
  return 0;
}

/**
 * USD yang diterima toko SEBELUM fee PayPal yang dibayar pembeli. null = tidak diketahui.
 * settings: { paypal_fee_pct, paypal_fee_flat_usd } (string/number; kosong → default).
 */
// Game yang dibayar dengan USD pricelist (tanpa fee PayPal di usd_total).
export const USD_PRICED_GAMES = new Set(["heart-sky-service", "joki-sky"]);

export function paypalUsdBase(order, settings = {}, { usdPriced = USD_PRICED_GAMES.has(order?.game_slug) } = {}) {
  const meta = order?.payment_meta || {};
  const base = num(meta.usd_base);
  if (base != null && base > 0) return base;
  const tot = num(meta.usd_total);
  if (tot == null || tot <= 0) return null;
  if (usdPriced) return tot;
  const pct = num(settings?.paypal_fee_pct) || PAYPAL_FEE_PCT_DEFAULT;
  const flat = num(settings?.paypal_fee_flat_usd) || PAYPAL_FEE_FLAT_USD_DEFAULT; // sama dengan web: 0/kosong → default
  const stripped = (tot - flat) / (1 + pct);
  return stripped > 0 ? stripped : null;
}

/** Rupiah yang benar-benar diterima toko untuk order ini (lihat aturan di atas). */
// opts.usdPriced: paksa aturan USD pricelist (heart/joki sheet tidak memilih game_slug).
export function receivedIdr(order, settings = {}, opts = {}) {
  const total = Math.round(Number(order?.total_idr) || 0);
  const m = method(order);
  if (m === "paypal" || m === "legacy_paypal") {
    const usd = paypalUsdBase(order, settings, opts.usdPriced == null ? undefined : { usdPriced: opts.usdPriced });
    return usd != null ? Math.round(usd * PAYPAL_RATE_IDR) : total;
  }
  if (m === "wallet" || m === "wise" || m === "legacy_wise" || m === "manual" || m === "legacy_qris" || m === "") return total;
  if (isIpaymuQris(order) || m === "qris_gopay") return total - storeAbsorbedFeeIdr(order);
  // iPaymu VA / retail, DOKU, lainnya: admin fee dibayar pembeli lalu dipotong gateway.
  return total - Math.round(Number(order?.admin_fee_idr) || 0);
}

/**
 * Rupiah yang dibayar pembeli untuk BARANG per unit (setelah voucher), tanpa
 * kode unik QRIS GoPay dan tanpa admin fee channel. Dipakai guard modal UniPlay.
 * Data lama tanpa total_idr → product_price_idr.
 */
export function collectedPerUnitIdr(order) {
  const qty = Math.max(1, Math.round(Number(order?.qty) || 1));
  const totalRaw = order?.total_idr;
  if (totalRaw == null || totalRaw === "") return Number(order?.product_price_idr) || 0;
  const total = Number(totalRaw) || 0;
  const unique = Number(order?.payment_meta?.unique_code_idr) || 0;
  const fee = Number(order?.admin_fee_idr) || 0;
  return Math.floor(Math.max(0, total - unique - fee) / qty);
}

// ── settings PayPal (cache 10 menit) ─────────────────────────
let cache = null;
let cacheAt = 0;
export async function loadPaypalFeeSettings(supabase) {
  if (cache && Date.now() - cacheAt < 10 * 60e3) return cache;
  try {
    const { data } = await supabase.from("settings").select("key, value").in("key", ["paypal_fee_pct", "paypal_fee_flat_usd"]);
    cache = Object.fromEntries((data || []).map((r) => [r.key, r.value]));
    cacheAt = Date.now();
  } catch {
    cache = cache || {};
  }
  return cache;
}
export function _resetPaypalSettingsCache() {
  cache = null;
  cacheAt = 0;
}
