// ═══════════════════════════════════════════════════════════
// Skyra Sync Worker — Entry Point
// 1. Catalog sync (cron, every 15 min)
// 2. Order poller (every 5s — check paid orders + new pending)
// 3. Telegram bot (long polling — manual confirm, commands)
// ═══════════════════════════════════════════════════════════

import "dotenv/config"; // auto-load .env
import cron from "node-cron";
import { runSync } from "./src/sync.js";
import { startPoller } from "./src/poller.js";
import { startBot, notifyAdmin } from "./src/telegram.js";
import { startSheetPoller, pushOrderToSheet } from "./src/sheet-sync.js";
import { startSheetResync } from "./src/sheet-resync.js";
import { startHttpServer } from "./src/http-server.js";
import { startReconcile } from "./src/reconcile.js";
import { startExpirer } from "./src/expirer.js";
import { startManualImportPoller } from "./src/manual-order.js";
import { startHeartCron } from "./src/heart/cron.js";
import { startJokiCron } from "./src/joki/cron.js";
import { startAdstorePrices } from "./src/adstore-prices.js";
import { startEmailOutbox } from "./src/email-outbox.js";
import { supabase } from "./src/supabase.js";
import { startCartVpsHeartbeat } from "./src/cart.js";

const CRON_SCHEDULE = process.env.CRON_SCHEDULE || "*/15 * * * *";

console.log("🚀 Skyra Sync Worker starting...");
console.log(`📅 Catalog sync schedule: ${CRON_SCHEDULE}`);

// ─────────────────────────────────────────────
// Print outbound IP (for UniPlay whitelist)
// ─────────────────────────────────────────────
async function printOutboundIP() {
  try {
    console.log("🔍 Checking outbound IP addresses...");
    const [ipv6Res, ipv4Res] = await Promise.allSettled([
      fetch("https://api6.ipify.org?format=json").then((r) => r.json()),
      fetch("https://api.ipify.org?format=json").then((r) => r.json()),
    ]);
    if (ipv6Res.status === "fulfilled") console.log(`📡 Outbound IPv6: ${ipv6Res.value.ip}`);
    if (ipv4Res.status === "fulfilled") console.log(`📡 Outbound IPv4: ${ipv4Res.value.ip}`);
  } catch (err) {
    console.error("Failed to check IP:", err.message);
  }
}

await printOutboundIP();

// ─────────────────────────────────────────────
// Start all services
// ─────────────────────────────────────────────

// 1. Catalog sync — initial run + cron
console.log("\n⚡ Running initial catalog sync...");
runSync().catch((e) => console.error("Initial sync error:", e));
cron.schedule(CRON_SCHEDULE, () => {
  runSync().catch((e) => console.error("Scheduled sync error:", e));
});

// 2. Order poller — paid orders auto-fulfill + new order notifs
startPoller();

// 3. Telegram bot — long-poll commands + inline callbacks
await startBot();

// 4. Sheet pricelist poller — pull from Google Sheet every 5 min
startSheetPoller();

// 5. HTTP server — iPaymu create payment + webhook (gateway bridge)
startHttpServer();

// 6. Daily UniPlay reconcile — 23:00 WIB summary to the owner
startReconcile(23);

// 7. Order expirer — flip pending_payment orders older than 24h to expired,
//    release their voucher reservations, push the row update to ORDER WEB.
startExpirer();
// Ulangi push Sheet yang gagal (status order di ORDER WEB / ORDER BY MANUAL tertinggal).
startSheetResync({ push: (o) => pushOrderToSheet(o), alert: (text, o) => notifyAdmin(text, {}, { kind: "sheet_sync", level: "important", orderCode: o.order_code }) });
// Impor order manual lama (ORDER BY MANUAL sejak 03/12) tiap 30 menit, read-only.
startManualImportPoller();

// Cek harga publik adstore tiap jam → LPH (harga + RIWAYAT). Matikan: ADSTORE_PRICES_ENABLED=false.
startAdstorePrices();

// 8. Heart (Sky) — cron router/pre-order/expire/payroll. Mati kecuali HEART_ENABLED=true.
await startHeartCron();

// 9. Joki (Sky) — cron router/purge kredensial/konsistensi/backup/payroll/sheet, atau
//    sinkron mode bayangan. Mati kecuali JOKI_ENABLED=true.
await startJokiCron();

// 10. Email pembeli (Resend) — paid / completed / failed-refunded. Mati kecuali RESEND_API_KEY diisi.
startEmailOutbox().catch((e) => console.error("Email outbox gagal start:", e?.message || e));

// 11. Keranjang (cart): tanda "VPS sadar keranjang" untuk web (settings.cart_vps_ready, tiap 5 menit).
startCartVpsHeartbeat(supabase);

console.log("\n✅ Worker running. Press Ctrl+C to stop.");

// Graceful shutdown
process.on("SIGINT", () => { console.log("\n👋 Shutting down..."); process.exit(0); });
process.on("SIGTERM", () => { console.log("\n👋 Shutting down..."); process.exit(0); });
