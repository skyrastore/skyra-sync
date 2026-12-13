// Flag Heart. Default MATI: tanpa HEART_ENABLED=true tidak ada cron, route
// Heart menjawab 503, dan modul actions (supabase) tidak dimuat.
export function heartEnabled() {
  return String(process.env.HEART_ENABLED || "false").trim().toLowerCase() === "true";
}

// Mode bayangan (owner 13/12): panel Heart tampil dengan data hasil sinkron
// dari sheet Heart lama, tapi SEMUA aksi tulis ditolak, cron operasional mati,
// dan tidak ada notif Heart yang terkirim. Butuh HEART_ENABLED=true juga.
// Cutover = HEART_SHADOW=false (+ cutover SQL).
export function heartShadow() {
  return heartEnabled() && String(process.env.HEART_SHADOW || "false").trim().toLowerCase() === "true";
}

export const SHADOW_REFUSE_MSG = "Mode bayangan — kerjakan di sistem lama sampai pindah";
