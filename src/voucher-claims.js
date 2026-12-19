// Sinkron reservasi voucher per pembeli (vouchers_claimed) saat status order berubah di luar
// checkout (audit 14/12/2026):
//  - order expired/cancelled lalu DIBAYAR → reservasi dipasang lagi (expirer sudah melepasnya);
//    kalau voucher itu sudah dipakai order lain → owner diberi peringatan (diskon dobel).
//  - order DIBATALKAN admin → reservasi dilepas (sama seperti expirer).
// VIP (voucher_discount_idr = 0) tidak pernah memesan reservasi → dilewati.
// Keranjang (cart, 19/12/2026): SATU reservasi untuk seluruh keranjang, kuncinya cart_id
// (= id baris pertama) — baris mana pun yang dioper ke sini memakai kunci yang sama.
import { supabase as defaultDb } from "./supabase.js";
import { hasVoucherClaim, voucherClaimKey } from "./cart.js";

const hasClaim = (o) => !!(o && o.user_id && hasVoucherClaim(o));

export async function reclaimVoucherOnRevive(order, deps = {}) {
  if (!hasClaim(order)) return { skipped: true };
  const db = deps.supabase || defaultDb;
  const now = new Date().toISOString();
  const key = voucherClaimKey(order);
  const base = () => db.from("vouchers_claimed").update({ used_at: now, used_order_id: key }).eq("user_id", order.user_id).eq("voucher_code", order.voucher_code);
  let { data, error } = await base().eq("used_order_id", key).select("voucher_code");
  if (!error && (!data || data.length === 0)) ({ data, error } = await base().is("used_at", null).select("voucher_code"));
  if (error) {
    console.error(`[voucher] reclaim gagal ${order.order_code}:`, error.message);
    return { ok: false, error: error.message };
  }
  if (!data || data.length === 0) {
    const msg = `⚠️ Voucher ${order.voucher_code} pada order ${order.order_code} sudah terpakai order lain milik pembeli yang sama (order ini dibayar setelah kedaluwarsa/batal). Diskon terpakai dua kali — cek manual.`;
    try {
      const alert = deps.recordAlert || (await import("./admin-alerts.js")).recordAlert;
      await alert(msg, { kind: "voucher_double_use", order_code: order.order_code });
    } catch (e) {
      console.warn("[voucher] alert gagal:", e?.message || e);
    }
    return { ok: false, doubleUse: true };
  }
  return { ok: true };
}

export async function releaseVoucherClaim(order, deps = {}) {
  if (!hasClaim(order)) return { skipped: true };
  const db = deps.supabase || defaultDb;
  const { error } = await db
    .from("vouchers_claimed")
    .update({ used_at: null, used_order_id: null })
    .eq("user_id", order.user_id)
    .eq("voucher_code", order.voucher_code)
    .eq("used_order_id", voucherClaimKey(order));
  if (error) console.error(`[voucher] release gagal ${order.order_code}:`, error.message);
  return { ok: !error };
}
