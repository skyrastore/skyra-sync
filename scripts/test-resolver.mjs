#!/usr/bin/env node
// Sanity test for src/uniplay-resolver.js — synthetic catalog, no API.

import { resolveUniplayItem } from "../src/uniplay-resolver.js";

let passed = 0;
let failed = 0;

function assert(name, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  ok  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

// Catalog with 3 items that trip different strategies.
const catalog = [
  {
    name: "Mobile Legends: Bang Bang Indonesia",
    id: "ENT_MLBB_ID",
    denom: [{ package: "5 Diamonds (5+0 Bonus)", id: "D_ML5", price: 1500 }],
  },
  {
    name: "Mobile Legends: Bang Bang - PH",
    id: "ENT_MLBB_PH",
    denom: [{ package: "5 Diamonds", id: "D_PH5", price: 2000 }],
  },
  {
    name: "Free Fire",
    id: "ENT_FF",
    denom: [{ package: "50 Diamonds", id: "D_FF50", price: 5000 }],
  },
];

// 1. Exact match
{
  const r = resolveUniplayItem({
    supplierSku: "free-fire--50-diamonds",
    catalogItems: catalog,
  });
  assert("exact match", r.ok && r.matchedVia === "exact" && r.item.id === "ENT_FF");
}

// 2. stripOrder match — order has "-id" but catalog uses "Indonesia".
// With MLBB-PH present too, stripping "-id" lands on an ambiguous key
// (MLBB Indonesia + MLBB PH both strip to "mobile-legends-bang-bang"),
// so the resolver refuses. This is the CCH rule in action.
{
  const r = resolveUniplayItem({
    supplierSku: "mobile-legends-bang-bang-id--5-diamonds-5-0-bonus",
    catalogItems: catalog,
  });
  assert(
    "stripOrder refuses when >1 regional variant in catalog",
    !r.ok && r.ambiguous === true,
    r.ok ? `unexpected ok, matchedVia=${r.matchedVia}` : "",
  );
}

// 2b. stripOrder succeeds when the catalog has only one regional variant.
{
  const singleRegion = [
    { name: "Free Fire Indonesia", id: "ENT_FF_ID", denom: [{ package: "50 Diamonds", id: "D_FFID50", price: 5000 }] },
  ];
  const r = resolveUniplayItem({
    supplierSku: "free-fire-id--50-diamonds",
    catalogItems: singleRegion,
  });
  assert(
    "stripOrder succeeds when stripped key has exactly one candidate",
    r.ok && r.matchedVia === "stripOrder" && r.item.id === "ENT_FF_ID",
    r.ok ? "" : r.error,
  );
}

// 3. stripCatalog match — add a catalog item without suffix, order carries the stripped slug
{
  const catalogWithBase = [
    { name: "Genshin Impact Indonesia", id: "ENT_GI_ID", denom: [{ package: "60 Genesis", id: "D_GI60", price: 10000 }] },
  ];
  const r = resolveUniplayItem({
    supplierSku: "genshin-impact--60-genesis",
    catalogItems: catalogWithBase,
  });
  assert("stripCatalog finds via stripped candidate",
    r.ok && r.matchedVia === "stripCatalog" && r.item.id === "ENT_GI_ID",
    r.ok ? "" : r.error);
}

// 4. Ambiguous — two catalog items with same stripped form
{
  const ambigCatalog = [
    { name: "PUBG Mobile - Indonesia", id: "ENT_PUBG_ID", denom: [{ package: "60 UC", id: "D_UC60", price: 15000 }] },
    { name: "PUBG Mobile - Philippines", id: "ENT_PUBG_PH", denom: [{ package: "60 UC", id: "D_UC60PH", price: 16000 }] },
  ];
  const r = resolveUniplayItem({
    supplierSku: "pubg-mobile--60-uc",
    catalogItems: ambigCatalog,
  });
  assert("ambiguous rejects with both candidates listed",
    !r.ok && r.ambiguous === true && r.error.includes("PUBG Mobile - Indonesia") && r.error.includes("PUBG Mobile - Philippines"),
    r.error);
}

// 5. Override wins over exact
{
  const r = resolveUniplayItem({
    supplierSku: "something-stale--5-diamonds-5-0-bonus",
    uniplayNameOverride: "Mobile Legends: Bang Bang Indonesia",
    catalogItems: catalog,
  });
  assert("override wins",
    r.ok && r.matchedVia === "override" && r.item.id === "ENT_MLBB_ID",
    r.ok ? "" : r.error);
}

// 6. Nothing matches
{
  const r = resolveUniplayItem({
    supplierSku: "does-not-exist--whatever",
    catalogItems: catalog,
  });
  assert("missing game reports error", !r.ok && r.error.includes("not found"));
}

// 7. Denom not found
{
  const r = resolveUniplayItem({
    supplierSku: "free-fire--999-diamonds",
    catalogItems: catalog,
  });
  assert("denom mismatch reports error", !r.ok && r.error.startsWith("Denom not found"));
}

// 8. Malformed sku
{
  const r = resolveUniplayItem({
    supplierSku: "no-separator-here",
    catalogItems: catalog,
  });
  assert("sku without -- rejected", !r.ok && r.error.includes("supplier_sku missing"));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
