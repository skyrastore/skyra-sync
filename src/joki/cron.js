// ═══════════════════════════════════════════════════════════
// Cron Joki (pengganti trigger Apps Script lama). Hanya bila JOKI_ENABLED=true.
// Jadwal WIB:
//   router 5 mnt · tutup antrean order kedaluwarsa 10 mnt · purge kredensial tiap jam ·
//   konsistensi 12 jam · backup harian 03:30 · payroll bulanan tgl 1–7 tiap jam :10
//   (sekali per bulan, kunci jsky_cron_runs) · GC file bukti yatim tiap jam :41 · notif worker gagal → ulang tiap 15 mnt (:03/:18/:33/:48) · LPH JOKI WEB 15 mnt (:12/:27/:42/:57).
// MODE BAYANGAN (JOKI_SHADOW=true): HANYA sinkron dari sheet lama tiap 30 menit.
// Auto-cancel unpaid = expirer orders umum (src/expirer.js) yang berlaku untuk semua game
// termasuk joki-sky; syncExpired menutup antrean jsky_orders-nya.
// Trigger lama yang tidak di-port: cleanupEmptyRows / archive / clear cache (tidak perlu di DB),
// onEdit guard (validasi ada di aksi admin), undo (diganti audit + aksi kebalikan).
// ═══════════════════════════════════════════════════════════
import cron from "node-cron";
import { jokiEnabled, jokiShadow } from "./enabled.js";

export const JOKI_WEB_SHEET_CRON = "12,27,42,57 * * * *";

/** Rencana jadwal (murni, dites). */
export function cronPlan(env = process.env) {
  if (!jokiEnabled(env)) return { mode: "off", jobs: [] };
  if (jokiShadow(env)) return { mode: "shadow", jobs: [["*/30 * * * *", "shadow-sync"]] };
  const jobs = [
    ["*/5 * * * *", "router"],
    ["*/10 * * * *", "expired"],
    ["17 * * * *", "purge-kredensial"],
    ["23 */12 * * *", "konsistensi"],
    ["30 3 * * *", "backup"],
    ["10 * 1-7 * *", "payroll"],
    ["41 * * * *", "proof-gc"],
    // Notif "order baru" ke grup worker yang gagal terkirim → coba lagi tiap 15 menit.
    ["3,18,33,48 * * * *", "notify-retry"],
  ];
  // Menit digeser (bukan */15): tidak bareng HEART WEB (4/19/34/49) atau job :00/:05/:10/:41 lain,
  // supaya kunci script LPH jarang bentrok.
  if (env.JOKI_SHEET_SYNC !== "false") jobs.push([JOKI_WEB_SHEET_CRON, "joki-web-sheet"]);
  return { mode: "live", jobs };
}

export async function startJokiCron(env = process.env) {
  const plan = cronPlan(env);
  if (plan.mode === "off") {
    console.log("🕯️ Joki: nonaktif (JOKI_ENABLED != true)");
    return false;
  }
  const tz = { timezone: "Asia/Jakarta" };
  if (plan.mode === "shadow") {
    const S = await import("./shadow.js");
    const sync = (label) => () =>
      S.runShadowSync({ label }).then(
        (r) => console.log(`[joki-shadow] ${label}: ${r?.message || "-"}`),
        (e) => console.error(`[joki-shadow] ${label} error:`, e?.message || e),
      );
    cron.schedule("*/30 * * * *", sync("cron"), tz);
    console.log("🕯️ Joki: MODE BAYANGAN (sinkron tiap 30 menit, aksi tulis ditolak)");
    sync("startup")();
    return true;
  }
  const A = await import("./actions.js");
  const run = (label, fn) => () =>
    fn().then(
      (r) => r?.message && console.log(`[joki-cron] ${label}: ${r.message}`),
      (e) => {
        console.error(`[joki-cron] ${label} error:`, e?.message || e);
        A.logJokiError("cron", label, null, e);
      },
    );
  const JOBS = {
    router: () => A.runRouter({ label: "cron" }),
    expired: () => A.syncExpired(),
    "purge-kredensial": () => A.purgeCredentials(),
    konsistensi: () => A.checkConsistency(),
    backup: async () => (await import("./backup.js")).backupJoki({ env }),
    payroll: () => A.monthlyPayroll(),
    "proof-gc": () => A.gcOrphanProofs(),
    "notify-retry": () => A.retryAssignNotifs(),
    "joki-web-sheet": async () => (await import("./sheet.js")).syncJokiSheet({ env }),
  };
  for (const [expr, name] of plan.jobs) cron.schedule(expr, run(name, JOBS[name]), tz);
  console.log("🕯️ Joki: cron aktif");
  run("router", JOBS.router)();
  run("purge-kredensial", JOBS["purge-kredensial"])();
  return true;
}
