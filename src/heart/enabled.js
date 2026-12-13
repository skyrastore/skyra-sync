// Flag Heart. Default MATI: tanpa HEART_ENABLED=true tidak ada cron, route
// Heart menjawab 503, dan modul actions (supabase) tidak dimuat.
export function heartEnabled() {
  return String(process.env.HEART_ENABLED || "false").trim().toLowerCase() === "true";
}
