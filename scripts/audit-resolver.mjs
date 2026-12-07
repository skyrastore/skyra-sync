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
// Output:
//   - counts per strategy that landed the match (exact / stripped)
//   - the games that nothing resolved + the closest catalog slug
//     by three-word prefix (the admin uses this to set
//     games.uniplay_name_override)
// ═══════════════════════════════════════════════════════════

import { getDTU, getVoucher, getPPOB } from "../src/uniplay.js";
import { supabase } from "../src/supabase.js";

function slugify(str) {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

const COUNTRY_SUFFIXES = [
  "all-bind", "non-bind", "bind",
  "exc-id-my-ph-ru-sg-tr",
  "indonesia", "malaysia", "thailand", "philippines", "russia", "turkey", "singapore",
  "global", "garena", "sea",
  "id", "my", "ph", "ru", "tr", "sg", "th",
];

function stripCountrySuffix(slug) {
  for (const suf of COUNTRY_SUFFIXES) {
    if (slug.endsWith(`-${suf}`)) {
      return slug.slice(0, -(suf.length + 1));
    }
  }
  return slug;
}

const [dtu, voucher, ppob] = await Promise.all([
  getDTU().catch((e) => {
    console.error("getDTU failed:", e.message);
    return [];
  }),
  getVoucher().catch((e) => {
    console.error("getVoucher failed:", e.message);
    return [];
  }),
  getPPOB().catch((e) => {
    console.error("getPPOB failed:", e.message);
    return [];
  }),
]);
const allItems = [...dtu, ...voucher, ...ppob];
console.log(`\nCatalog loaded: dtu=${dtu.length} voucher=${voucher.length} ppob=${ppob.length} total=${allItems.length}\n`);

const bySlug = new Map();
const byStripped = new Map();
for (const item of allItems) {
  const s = slugify(item.name);
  bySlug.set(s, item);
  const stripped = stripCountrySuffix(s);
  if (stripped !== s && !byStripped.has(stripped)) {
    byStripped.set(stripped, item);
  }
}

const { data: products, error } = await supabase
  .from("products")
  .select("id, supplier_sku, name, game_id, games:game_id(slug, name, uniplay_name_override)")
  .eq("supplier", "uniplay")
  .eq("is_available", true);

if (error) {
  console.error("supabase query failed:", error);
  process.exit(1);
}

console.log(`Products supplier=uniplay, is_available=true: ${products.length}\n`);

const strategyHits = { override: 0, exact: 0, stripOrder: 0, stripCatalog: 0, fail: 0, denomFail: 0 };
const failByGameSlug = new Map();
const failDetails = [];

for (const p of products) {
  const sku = p.supplier_sku || "";
  if (!sku.includes("--")) {
    strategyHits.fail++;
    continue;
  }
  const [gameSlug, denomSlug] = sku.split("--");
  let item = null;
  let via = null;

  const override = p.games?.uniplay_name_override;
  if (override) {
    item = bySlug.get(slugify(override));
    if (item) via = "override";
  }
  if (!item) {
    item = bySlug.get(gameSlug);
    if (item) via = "exact";
  }
  if (!item) {
    const stripped = stripCountrySuffix(gameSlug);
    if (stripped !== gameSlug) {
      item = bySlug.get(stripped) || byStripped.get(stripped);
      if (item) via = "stripOrder";
    }
  }
  if (!item) {
    item = byStripped.get(gameSlug);
    if (item) via = "stripCatalog";
  }

  if (!item) {
    strategyHits.fail++;
    failByGameSlug.set(gameSlug, (failByGameSlug.get(gameSlug) || 0) + 1);
    continue;
  }

  const denom = (item.denom || []).find((d) => slugify(d.package) === denomSlug);
  if (!denom) {
    strategyHits.denomFail++;
    failDetails.push({ sku, matched: item.name, via, missingDenom: denomSlug });
    continue;
  }

  strategyHits[via === "override" ? "override" : via === "exact" ? "exact" : via === "stripOrder" ? "stripOrder" : "stripCatalog"]++;
}

console.log("─── Resolution by strategy ───");
console.log(`  override:    ${strategyHits.override}`);
console.log(`  exact:       ${strategyHits.exact}`);
console.log(`  stripOrder:  ${strategyHits.stripOrder}  (order's slug had a suffix the catalog doesn't carry)`);
console.log(`  stripCatalog:${strategyHits.stripCatalog}  (catalog's slug had a suffix the order doesn't carry)`);
console.log(`  fail:        ${strategyHits.fail}  (no game matched)`);
console.log(`  denomFail:   ${strategyHits.denomFail}  (game matched, denom did not)`);
console.log();

if (failByGameSlug.size) {
  console.log("─── Failing game slugs (set games.uniplay_name_override for each) ───");
  const sorted = [...failByGameSlug.entries()].sort((a, b) => b[1] - a[1]);
  for (const [slug, count] of sorted) {
    const first3 = slug.split("-").slice(0, 3).join("-");
    const suggestion = [...bySlug.keys()].find((k) => k.startsWith(first3));
    console.log(`  ${count.toString().padStart(4)} · ${slug}${suggestion ? `   ≈ catalog has "${suggestion}"` : ""}`);
  }
  console.log();
}

if (failDetails.length) {
  console.log("─── Denom mismatches (first 15) ───");
  for (const d of failDetails.slice(0, 15)) {
    console.log(`  ${d.sku}  (via ${d.via} → "${d.matched}", denom "${d.missingDenom}" not in that item's denoms)`);
  }
  console.log();
}
