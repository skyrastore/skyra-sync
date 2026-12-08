#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// One-shot backfill: re-push every paid/done/failed/cancelled order
// to Apps Script upsert_order so the sheet's cost_idr + store_fee_idr
// columns catch up after the sheet-sync wire-format bump + Apps Script
// handler update.
//
// Idempotent: upsert_order keys on order_code, so a re-push updates
// the row in place (never duplicates). Safe to run multiple times.
//
// Usage from VPS:
//   cd ~/skyra-sync
//   node scripts/backfill-order-web.mjs            # dry-run (default)
//   node scripts/backfill-order-web.mjs --execute  # actually push
//
// Env: same as the running service (APPS_SCRIPT_URL, APPS_SCRIPT_SECRET,
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, DOKU_ENV / IPAYMU_ENV).
// Run `node --env-file=.env scripts/backfill-order-web.mjs ...` if your
// VPS sources the .env via pm2 only.
//
// Rate limit: Apps Script Web Apps cap ~300 requests/min. We space 300 ms
// between calls so a 1000-row backfill finishes in ~5 min without tripping.
// ═══════════════════════════════════════════════════════════

import { supabase } from "../src/supabase.js";
import { pushOrderToSheet } from "../src/sheet-sync.js";

const EXECUTE = process.argv.includes("--execute");
const SLEEP_MS = Number(process.env.BACKFILL_SLEEP_MS) || 300;

// Only republish terminal-or-visible rows. pending_payment / expired are
// not in ORDER WEB to begin with and don't need touching.
const STATUSES = ["paid", "fulfilling", "done", "failed", "cancelled", "refunded"];

// Hard cutoff — orders older than this belong to the pre-03/12 books
// (iTunes/Xbox saldo opening balance in STOK ALL already absorbed
// those costs). Re-pushing them now double-books modal against the
// new ledger. Override only for a one-off historical repair via env.
// CLI: BACKFILL_SINCE=2026-01-01 node scripts/backfill-order-web.mjs
const SINCE_ISO = (process.env.BACKFILL_SINCE || "2026-12-03") + "T00:00:00+07:00";

async function main() {
  console.log(`📊 Backfill ORDER WEB · mode=${EXECUTE ? "EXECUTE" : "DRY-RUN"} · sleep=${SLEEP_MS}ms`);
  console.log(`   Statuses: ${STATUSES.join(", ")}`);
  console.log(`   Since:    ${SINCE_ISO} (orders older are skipped — pre-03/12 books)`);

  // Page through orders oldest-first so the sheet is written in the same
  // order a live stream would have produced. Supabase paginates at 1000
  // by default; range() lets us walk past that.
  const PAGE = 500;
  let from = 0;
  let total = 0;
  let pushed = 0;
  let skipped = 0;
  let failed = 0;

  for (;;) {
    const { data, error } = await supabase
      .from("orders")
      .select("*")
      .in("status", STATUSES)
      .gte("created_at", SINCE_ISO)
      .order("created_at", { ascending: true })
      .range(from, from + PAGE - 1);

    if (error) {
      console.error("Supabase query error:", error.message);
      process.exit(1);
    }
    if (!data || data.length === 0) break;

    for (const order of data) {
      total++;
      if (!EXECUTE) {
        console.log(`  DRY ${order.order_code} (${order.status}) · ${order.product_name}`);
        continue;
      }
      try {
        const res = await pushOrderToSheet(order);
        if (res?.skipped === "sandbox") {
          skipped++;
          console.log(`  ⏭️  ${order.order_code} skipped (sandbox)`);
        } else if (res?.success) {
          pushed++;
          if (total % 50 === 0) console.log(`  … ${total} processed, ${pushed} pushed`);
        } else {
          failed++;
          console.warn(`  ⚠️  ${order.order_code} failed: ${res?.message || "unknown"}`);
        }
      } catch (e) {
        failed++;
        console.error(`  ❌ ${order.order_code} threw:`, e.message);
      }
      if (SLEEP_MS > 0) await new Promise((r) => setTimeout(r, SLEEP_MS));
    }

    if (data.length < PAGE) break;
    from += PAGE;
  }

  console.log("");
  console.log("─".repeat(50));
  console.log(`Total:    ${total}`);
  console.log(`Pushed:   ${pushed}`);
  console.log(`Skipped:  ${skipped}`);
  console.log(`Failed:   ${failed}`);
  console.log(`Mode:     ${EXECUTE ? "EXECUTE (sheet modified)" : "DRY-RUN (no writes)"}`);
  if (!EXECUTE) console.log("\nAdd --execute to actually push.");
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
