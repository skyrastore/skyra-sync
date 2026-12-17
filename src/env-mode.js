// Satu tempat untuk menjawab "ini toko sungguhan atau masih uji coba?".
// Dulu tiap modul mengecek DOKU_ENV / IPAYMU_ENV sendiri-sendiri. Sejak iPaymu
// tidak dipakai (17/12/2026) penandanya SKYRA_ENV=production; dua nama lama
// tetap dihormati supaya .env yang sudah jalan tidak perlu diubah.
const isProd = (v) => String(v || "").trim().toLowerCase() === "production";

export function isProductionEnv(env = process.env) {
  return isProd(env.SKYRA_ENV) || isProd(env.DOKU_ENV) || isProd(env.IPAYMU_ENV);
}
