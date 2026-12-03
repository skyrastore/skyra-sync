// One-off: push a specific order_code to the ORDER WEB sheet.
// Used to back-fill rows that slipped through the sandbox gate.
// Run from the VPS: node scripts/backfill-order-to-sheet.js SKY-20261203-DFCF13

import "dotenv/config";
import { supabase } from "../src/supabase.js";
import { pushOrderToSheet } from "../src/sheet-sync.js";

const orderCode = process.argv[2];
if (!orderCode) {
  console.error("usage: node scripts/backfill-order-to-sheet.js <ORDER_CODE>");
  process.exit(1);
}

const { data, error } = await supabase
  .from("orders")
  .select("*")
  .eq("order_code", orderCode)
  .single();

if (error || !data) {
  console.error(`order ${orderCode} not found:`, error?.message || "no row");
  process.exit(1);
}

console.log(`found ${orderCode} · status=${data.status} · total=${data.total_idr}`);
const result = await pushOrderToSheet(data);
console.log("push result:", result);
process.exit(result.success ? 0 : 1);
