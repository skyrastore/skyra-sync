// ═══════════════════════════════════════════════════════════
// Cron Heart (pengganti trigger Apps Script). Hanya jalan bila
// HEART_ENABLED=true. Jadwal WIB (Asia/Jakarta):
//   router 5 mnt · release pre-order 5 mnt · expire tiap jam ·
//   konsistensi 12 jam · payroll bulanan tgl 1–7 tiap jam (:05; jalan sekali,
//   gagal → kunci dilepas → diulang jam berikutnya) · pengingat 15:05 ·
//   backup Minggu 03:00 · LPH HEART WEB tiap 15 menit (:04/:19/:34/:49).
// Notif gaji & pengingat harian dijaga heart_cron_runs (job, periode) →
// tidak dobel walau restart / 2 instance.
//
// Trigger lama yang SENGAJA tidak di-port:
//   autoCancelUnpaidOrders → expirer web utama (QRIS 60 mnt, PayPal/Wise 24 j)
//   cleanupEmptyRows / archiveOldData / autoClearCacheHeart → tidak perlu di DB
//     (tidak ada baris kosong; data lama tetap di tabel, query ber-index)
//   _onEditWorkersBlacklist → validasi di route admin (workerUpdate/blacklistAdd)
//   backupSpreadsheet → backupHeart() di bawah + backup harian Supabase
// ═══════════════════════════════════════════════════════════

import cron from "node-cron";
import { heartEnabled, heartShadow } from "./enabled.js";

// LPH HEART WEB tiap 15 menit di menit 4/19/34/49 (JOKI WEB di 12/27/42/57).
export const HEART_WEB_SHEET_CRON = "4,19,34,49 * * * *";

export async function startHeartCron() {
  if (!heartEnabled()) {
    console.log("💗 Heart: nonaktif (HEART_ENABLED != true)");
    return false;
  }
  const tz = { timezone: "Asia/Jakarta" };
  if (heartShadow()) {
    // Mode bayangan: TIDAK ada router/release/expire/payroll/pengingat/backup/
    // sheet HEART WEB. Hanya sinkron data dari sheet Heart lama tiap 30 menit.
    const S = await import("./shadow.js");
    const sync = (label) => () =>
      S.runShadowSync({ label }).then(
        (r) => console.log(`[heart-shadow] ${label}: ${r?.message || "-"}`),
        (e) => console.error(`[heart-shadow] ${label} error:`, e?.message || e),
      );
    cron.schedule("*/30 * * * *", sync("cron"), tz);
    console.log("💗 Heart: MODE BAYANGAN (sinkron tiap 30 menit, aksi tulis ditolak)");
    sync("startup")();
    return true;
  }
  const A = await import("./actions.js");
  const run = (label, fn) => () =>
    fn().then(
      (r) => r?.message && console.log(`[heart-cron] ${label}: ${r.message}`),
      (e) => {
        console.error(`[heart-cron] ${label} error:`, e?.message || e);
        A.logHeartError("cron", label, null, e);
      },
    );
  cron.schedule("*/5 * * * *", run("router", () => A.runRouter({ label: "cron" })), tz);
  cron.schedule("*/5 * * * *", run("release", () => A.releasePreOrders({ label: "cron" })), tz);
  cron.schedule("7 * * * *", run("expire", () => A.autoExpire({ label: "cron" })), tz);
  cron.schedule("13 */12 * * *", run("konsistensi", () => A.checkConsistency()), tz);
  cron.schedule("5 * 1-7 * *", run("payroll", () => A.monthlyPayroll()), tz);
  cron.schedule("0 3 * * 0", run("backup", async () => (await import("./backup.js")).backupHeart()), tz);
  // Pembukuan LPH tab HEART WEB (Tahap D). HEART_SHEET_SYNC=false untuk mematikan.
  if (process.env.HEART_SHEET_SYNC !== "false") {
    // Menit digeser (bukan */15) supaya tidak bareng JOKI WEB (12,27,42,57) maupun
    // job :00/:05/:10 lain → kunci script LPH jarang bentrok.
    cron.schedule(HEART_WEB_SHEET_CRON, run("heart-web-sheet", async () => (await import("./sheet.js")).syncHeartSheet()), tz);
  }
  const st = await A.getSettings().catch(() => ({ resetHour: 15 }));
  cron.schedule(`5 ${st.resetHour ?? 15} * * *`, run("pengingat", () => A.dailyReminder()), tz);
  console.log("💗 Heart: cron aktif");
  run("router", () => A.runRouter({ label: "startup" }))();
  return true;
}
