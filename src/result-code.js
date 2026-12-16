// Kode hasil dari UniPlay (token PLN 20 digit / kode redeem voucher). Nama field-nya
// tidak konsisten antar produk, jadi cek nama yang dikenal dulu lalu pola umum.
export function pickResultCode(info = {}) {
  if (!info || typeof info !== "object") return null;
  const known = ["trx_resp_voucher_code", "trxRespVoucherCode", "trx_resp_vouchercode", "voucher_code", "voucherCode", "kode_voucher", "trx_voucher_code"];
  for (const k of known) {
    const v = info[k];
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number") return String(v);
  }
  for (const [k, v] of Object.entries(info)) {
    if (/(voucher|redeem).*(code|kode)|(code|kode).*(voucher|redeem)/i.test(k) && typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}
