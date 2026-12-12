// ═══════════════════════════════════════════════════════════
// Cron Heart (pengganti trigger Apps Script). Hanya jalan bila
// HEART_ENABLED=true. Jadwal WIB (Asia/Jakarta):
//   router 5 mnt · release pre-order 15 mnt · expire tiap jam ·
//   konsistensi 12 jam · payroll bulanan tgl 1 08:00 · pengingat 15:05.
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
  cron.schedule("*/15 * * * *", run("release", () => A.releasePreOrders({ label: "cron" })), tz);
  cron.schedule("7 * * * *", run("expire", () => A.autoExpire({ label: "cron" })), tz);
  cron.schedule("13 */12 * * *", run("konsistensi", () => A.checkConsistency()), tz);
  cron.schedule("0 8 1 * *", run("payroll", () => A.monthlyPayroll()), tz);
  const st = await A.getSettings().catch(() => ({ resetHour: 15 }));
  cron.schedule(`5 ${st.resetHour ?? 15} * * *`, run("pengingat", () => A.dailyReminder()), tz);
  console.log("💗 Heart: cron aktif");
  run("router", () => A.runRouter({ label: "startup" }))();
  return true;
}
