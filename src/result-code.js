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

// Game yang hasilnya berupa KODE untuk pembeli. Satu sumber untuk fulfill.js dan
// buyer-email.js (dulu fulfill memakai === dan email memakai startsWith).
// Slug nyata di DB (17/12/2026): "ppob-token-pln" dan "voucher-*".
export const PLN_TOKEN_SLUG = "ppob-token-pln";
export function resultTypeForSlug(slug) {
  const s = String(slug || "");
  if (s.startsWith(PLN_TOKEN_SLUG)) return "pln_token";
  if (s.startsWith("voucher-")) return "voucher_code";
  return null;
}

// Kode belum ada di jawaban confirm → tanya ulang lewat check-order beberapa kali.
// check() → info order dari supplier; onAttempt({ attempt, found, keys?, error? }) untuk log.
export async function recheckResultCode({ check, retries = 4, waitMs = 2500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onAttempt = async () => {} }) {
  // Pencatatan log tidak boleh menggagalkan apa pun: kode yang SUDAH ketemu tetap
  // dikembalikan, dan error log tidak boleh lolos keluar (supplier sudah dibayar).
  const note = async (a) => {
    try {
      await onAttempt(a);
    } catch {
      /* log gagal → abaikan */
    }
  };
  for (let i = 0; i < retries; i++) {
    await sleep(waitMs);
    try {
      const info = await check();
      const code = pickResultCode(info);
      await note({ attempt: i + 1, found: !!code, keys: Object.keys(info || {}) });
      if (code) return code;
    } catch (err) {
      await note({ attempt: i + 1, found: false, error: err?.message || String(err) });
    }
  }
  return null;
}

const escTg = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Peringatan admin (Telegram, HTML) bila kode tetap kosong setelah dicek ulang.
export function missingCodeAlert({ resultType, orderCode, productName, ref }) {
  const pln = resultType === "pln_token";
  return (
    `⚠️ <b>${pln ? "Token PLN belum terbaca" : "Kode voucher belum terbaca"}</b>\nOrder: <code>${escTg(orderCode)}</code>\nProduk: ${escTg(productName || "-")}\n` +
    `Supplier sudah memproses (ref ${escTg(ref || "?")}), tapi ${pln ? "tokennya" : "kodenya"} tidak ada di jawaban. ` +
    `Ambil ${pln ? "tokennya" : "kodenya"} dari dashboard supplier (Riwayat Transaksi) dan kirim ke pembeli.`
  );
}
