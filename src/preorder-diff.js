// Selisih harga pre-order (cermin web lib/preorder-diff.ts). Harga pre-order dikunci; kalau harga
// asli saat rilis lebih tinggi, pembeli menambah selisihnya dulu. Order yang masih kurang bayar
// tidak boleh di-DONE, kecuali sudah "settled" (tambahan diterima) atau "waived" (dilewati owner).
export function preorderDiffIdr(order, finalPriceIdr) {
  const final = Math.round(Number(finalPriceIdr));
  if (!Number.isFinite(final) || final <= 0) return 0;
  const qty = Math.max(1, Math.floor(Number(order.qty)) || 1);
  const addon = Math.max(0, Math.round(Number(order.custom_data?.addon_friendship_price_idr) || 0));
  const paid = Math.max(0, Math.round(Number(order.subtotal_idr) || 0) - addon);
  return final * qty - paid;
}

export function isPreorderOrder(createdAt, eventStart) {
  const c = createdAt ? Date.parse(createdAt) : NaN;
  const s = eventStart ? Date.parse(eventStart) : NaN;
  return !Number.isNaN(c) && !Number.isNaN(s) && c < s;
}

/** Rupiah yang masih menahan pengiriman (0 = tidak ada / sudah beres). */
export function preorderDueIdr(order, finalPriceIdr, eventStart, state) {
  if (!isPreorderOrder(order.created_at, eventStart)) return 0;
  const diff = preorderDiffIdr(order, finalPriceIdr);
  return diff > 0 && state !== "settled" && state !== "waived" ? diff : 0;
}
