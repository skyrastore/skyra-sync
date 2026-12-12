// ═══════════════════════════════════════════════════════════
// Cron Heart (pengganti trigger Apps Script). Hanya jalan bila
// HEART_ENABLED=true. Jadwal WIB (Asia/Jakarta):
//   router 5 mnt · release pre-order 5 mnt · expire tiap jam ·
//   konsistensi 12 jam · payroll bulanan tgl 1–7 tiap jam (:05; jalan sekali,
//   gagal → kunci dilepas → diulang jam berikutnya) · pengingat 15:05 ·
//   backup Minggu 03:00 · LPH HEART WEB tiap 15 menit.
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
import { heartEnabled } from "./enabled.js";

export async function startHeartCron() {
  if (!heartEnabled()) {
    console.log("💗 Heart: nonaktif (HEART_ENABLED != true)");
    return false;
  }
  const A = await import("./actions.js");
  const tz = { timezone: "Asia/Jakarta" };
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
    cron.schedule("*/15 * * * *", run("heart-web-sheet", async () => (await import("./sheet.js")).syncHeartSheet()), tz);
  }
  const st = await A.getSettings().catch(() => ({ resetHour: 15 }));
  cron.schedule(`5 ${st.resetHour ?? 15} * * *`, run("pengingat", () => A.dailyReminder()), tz);
  console.log("💗 Heart: cron aktif");
  run("router", () => A.runRouter({ label: "startup" }))();
  return true;
}
