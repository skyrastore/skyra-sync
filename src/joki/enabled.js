// Flag Joki (Sky) di VPS — pola src/heart/enabled.js. Default MATI: tanpa
// JOKI_ENABLED=true tidak ada cron Joki, route Joki menjawab 503, router tidak jalan.
// Mode bayangan (JOKI_SHADOW=true, butuh JOKI_ENABLED=true): panel tampil dengan
// data hasil sinkron sheet Joki lama, SEMUA aksi tulis ditolak, cron operasional
// mati (hanya sinkron), dan tidak ada notif Telegram Joki.
export function jokiEnabled(env = process.env) {
  return String(env.JOKI_ENABLED || "false").trim().toLowerCase() === "true";
}
export function jokiShadow(env = process.env) {
  return jokiEnabled(env) && String(env.JOKI_SHADOW || "false").trim().toLowerCase() === "true";
}
export const SHADOW_REFUSE_MSG = "Mode bayangan — kerjakan di sistem lama sampai pindah";
