#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// audit-resolver — walk every supplier=uniplay product and
// exercise the same lookup pipeline that fulfill.js uses, so
// failures that would land on buyers are visible before anyone
// pays.
//
// Run from the VPS (or anywhere with UNIPLAY_API_KEY + SUPABASE
// env vars) with `node scripts/audit-resolver.mjs`.
//
// Shares src/uniplay-resolver.js with fulfilment + inquiry so the
// three can never diverge.
// ═══════════════════════════════════════════════════════════

import { getDTU, getVoucher, getPPOB } from "../src/uniplay.js";
import { supabase } from "../src/supabase.js";
import { resolveUniplayItem, buildCatalogIndex, slugify } from "../src/uniplay-resolver.js";

// Sequential — UniPlay only honors one live access token at a time.
// The mutex inside uniplay.js serializes these anyway, but keeping
// the awaits explicit documents intent and makes a one-off run of
// this script against an older uniplay.js revision safe too.
const dtu = await getDTU().catch((e) => {
  console.error("getDTU failed:", e.message);
  return [];
});
const voucher = await getVoucher().catch((e) => {
  console.error("getVoucher failed:", e.message);
  return [];
});
const ppob = await getPPOB().catch((e) => {
  console.error("getPPOB failed:", e.message);
  return [];
});
const catalogItems = [...dtu, ...voucher, ...ppob];
console.log(`\nCatalog loaded: dtu=${dtu.length} voucher=${voucher.length} ppob=${ppob.length} total=${catalogItems.length}\n`);

const { bySlug } = buildCatalogIndex(catalogItems);

// Supabase caps a single response at 1000 rows by default, and the catalog
// currently has ~1700 uniplay products with is_available=true. Paginate
// through until the server returns fewer than PAGE_SIZE rows so no product
// gets silently excluded from the audit.
const PAGE_SIZE = 1000;
const products = [];
for (let from = 0; ; from += PAGE_SIZE) {
  const { data: page, error } = await supabase
    .from("products")
    .select("id, supplier_sku, name, game_id, price_idr, games:game_id(slug, name, uniplay_name_override)")
    .eq("supplier", "uniplay")
    .eq("is_available", true)
    .order("id", { ascending: true })
    .range(from, from + PAGE_SIZE - 1);
  if (error) {
    console.error("supabase query failed:", error);
    process.exit(1);
  }
  if (!page || page.length === 0) break;
  products.push(...page);
  if (page.length < PAGE_SIZE) break;
}

console.log(`Products supplier=uniplay, is_available=true: ${products.length}\n`);

const strategyHits = { override: 0, exact: 0, stripOrder: 0, stripCatalog: 0 };
const skuMissing = [];
const gameMissing = new Map();          // gameSlug → count — game NOT matched at all
const ambiguous = new Map();             // gameSlug → error string
const denomMismatches = [];              // {sku, error} — game OK, denom missing
const priceLoss = [];                    // {sku, matchedGame, denomPrice, sellPrice}

for (const p of products) {
  const sku = p.supplier_sku || "";
  if (!sku.includes("--")) {
    skuMissing.push(p.id);
    continue;
  }
  const gamesRel = Array.isArray(p.games) ? p.games[0] : p.games;
  const override = gamesRel?.uniplay_name_override || null;

  const res = resolveUniplayItem({ supplierSku: sku, uniplayNameOverride: override, catalogItems });
  if (!res.ok) {
    if (res.ambiguous) {
      ambiguous.set(sku.split("--")[0], res.error);
    } else if (res.error.startsWith("Denom not found")) {
      // Game matched, only the denom slug didn't — record SEPARATELY so a
      // single mistyped denom doesn't make its game look unmatched.
      denomMismatches.push({ sku, error: res.error });
    } else {
      const [gameSlug] = sku.split("--");
      gameMissing.set(gameSlug, (gameMissing.get(gameSlug) || 0) + 1);
    }
    continue;
  }

  strategyHits[res.matchedVia] = (strategyHits[res.matchedVia] || 0) + 1;

  const denomPrice = Number(res.denom.price || 0);
  const sellPrice = Number(p.price_idr || 0);
  if (sellPrice > 0 && denomPrice > sellPrice) {
    priceLoss.push({ sku, matchedGame: res.item.name, denomPrice, sellPrice });
  }
}

console.log("─── Resolution by strategy ───");
console.log(`  override:    ${strategyHits.override || 0}`);
console.log(`  exact:       ${strategyHits.exact || 0}`);
console.log(`  stripOrder:  ${strategyHits.stripOrder || 0}  (order's slug had a suffix the catalog doesn't carry)`);
console.log(`  stripCatalog:${strategyHits.stripCatalog || 0}  (catalog's slug had a suffix the order doesn't carry)`);
console.log(`  missing:     ${[...gameMissing.values()].reduce((a, b) => a + b, 0)}  (no game matched)`);
console.log(`  denomFail:   ${denomMismatches.length}  (game matched, denom did not)`);
console.log(`  ambiguous:   ${ambiguous.size}  (>1 candidate for a stripped slug — HARD FAIL)`);
console.log(`  skuMissing:  ${skuMissing.length}  (product row has no "--" in supplier_sku)`);
console.log();

if (ambiguous.size) {
  console.log("─── Ambiguous game slugs (admin MUST set games.uniplay_name_override) ───");
  for (const [slug, err] of ambiguous) {
    console.log(`  ${slug}:  ${err}`);
  }
  console.log();
}

if (gameMissing.size) {
  console.log("─── Unmatched game slugs (set games.uniplay_name_override) ───");
  const sorted = [...gameMissing.entries()].sort((a, b) => b[1] - a[1]);
  for (const [slug, count] of sorted) {
    const first3 = slug.split("-").slice(0, 3).join("-");
    const suggestion = [...bySlug.keys()].find((k) => k.startsWith(first3));
    console.log(`  ${count.toString().padStart(4)} · ${slug}${suggestion ? `   ≈ catalog has "${suggestion}"` : ""}`);
  }
  console.log();
}

if (priceLoss.length) {
  console.log("─── Price guard: UniPlay cost > sell price (would sell at a loss) ───");
  for (const r of priceLoss.slice(0, 20)) {
    console.log(`  ${r.sku}  (${r.matchedGame})  modal Rp ${r.denomPrice.toLocaleString("id-ID")} > jual Rp ${r.sellPrice.toLocaleString("id-ID")}`);
  }
  if (priceLoss.length > 20) console.log(`  ... (${priceLoss.length - 20} more)`);
  console.log();
}

if (denomMismatches.length) {
  console.log("─── Denom mismatches (first 15) ───");
  for (const d of denomMismatches.slice(0, 15)) {
    console.log(`  ${d.sku}  ${d.error}`);
  }
  console.log();
}
