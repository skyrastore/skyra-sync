// ═══════════════════════════════════════════════════════════
// UniPlay resolver — shared module
//
// One source of truth for turning a stored supplier_sku +
// (optional) admin override into the live UniPlay item + denom.
// Imported by fulfill.js (fulfilment path), http-server.js
// (pre-pay inquiry) and scripts/audit-resolver.mjs so the three
// never diverge.
//
// Lookup strategies, first hit wins:
//   1. `override` — admin set games.uniplay_name_override. Slugify
//      the override verbatim and look it up in the catalog.
//   2. `exact`    — stored slug matches a catalog item slug.
//   3. `stripOrder` — strip a known country / edition suffix from
//      the order's slug and retry the catalog lookup.
//   4. `stripCatalog` — scan the catalog for items whose stripped
//      slug equals the order's slug.
//
// Ambiguity is a HARD FAIL. Strategies 3 and 4 can match more
// than one catalog item ("...-ph" and "...-id" both strip to the
// same key); when that happens the resolver refuses to pick one
// and reports the candidates. The fulfilment path marks the
// order failed, the inquiry endpoint rejects the pre-pay check,
// and the audit script flags the slug for admin attention. This
// is the "jangan pernah dipakai transaksi asli kalau ambigu" rule.
// ═══════════════════════════════════════════════════════════

export function slugify(str) {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

// Longest-first so "all-bind" matches before "bind", "indonesia"
// before "id", and so on.
const COUNTRY_SUFFIXES = [
  "all-bind", "non-bind", "bind",
  "exc-id-my-ph-ru-sg-tr",
  "indonesia", "malaysia", "thailand", "philippines", "russia", "turkey", "singapore",
  "global", "garena", "sea",
  "id", "my", "ph", "ru", "tr", "sg", "th",
];

export function stripCountrySuffix(slug) {
  for (const suf of COUNTRY_SUFFIXES) {
    if (slug.endsWith(`-${suf}`)) {
      return slug.slice(0, -(suf.length + 1));
    }
  }
  return slug;
}

// Build a catalog index that keeps EVERY candidate for a stripped
// key, not just the first one. The resolver reads these lists to
// decide whether a stripped-slug match is unique or ambiguous.
export function buildCatalogIndex(allItems) {
  const bySlug = new Map();
  const byStripped = new Map();
  for (const item of allItems) {
    const s = slugify(item.name);
    bySlug.set(s, item);
    const stripped = stripCountrySuffix(s);
    if (stripped !== s) {
      const list = byStripped.get(stripped) || [];
      list.push(item);
      byStripped.set(stripped, list);
    }
  }
  return { bySlug, byStripped };
}

function names(items) {
  return items.map((it) => `"${it.name}"`).join(", ");
}

// Public entry point. `supplierSku` is the stored stable key; the
// optional `uniplayNameOverride` is games.uniplay_name_override. Catalog
// is any iterable of items with .name and .denom[] — pass `[...dtu,
// ...voucher, ...ppob]`.
//
// Returns one of:
//   { ok: true, item, denom, matchedVia, attempts }
//   { ok: false, error, attempts, ambiguous? }
// Callers use `attempts` to log what was tried.
export function resolveUniplayItem({ supplierSku, uniplayNameOverride, catalogItems }) {
  const attempts = [];
  if (!supplierSku || !supplierSku.includes("--")) {
    return { ok: false, error: `supplier_sku missing "--" separator: ${supplierSku}`, attempts };
  }
  const [gameSlug, denomSlug] = supplierSku.split("--");
  const { bySlug, byStripped } = buildCatalogIndex(catalogItems);

  let item = null;
  let matchedVia = null;

  // 1. Override
  if (uniplayNameOverride) {
    const overrideSlug = slugify(uniplayNameOverride);
    attempts.push({ strategy: "override", slug: overrideSlug });
    item = bySlug.get(overrideSlug) || null;
    if (item) matchedVia = "override";
  }

  // 2. Exact
  if (!item) {
    attempts.push({ strategy: "exact", slug: gameSlug });
    item = bySlug.get(gameSlug) || null;
    if (item) matchedVia = "exact";
  }

  // 3. Strip order side — stripped order key must land on an exact
  // catalog slug (1:1 by construction) OR on a byStripped bucket
  // with exactly one entry.
  if (!item) {
    const stripped = stripCountrySuffix(gameSlug);
    if (stripped !== gameSlug) {
      attempts.push({ strategy: "stripOrder", slug: stripped });
      const exact = bySlug.get(stripped);
      if (exact) {
        item = exact;
        matchedVia = "stripOrder";
      } else {
        const candidates = byStripped.get(stripped) || [];
        if (candidates.length === 1) {
          item = candidates[0];
          matchedVia = "stripOrder";
        } else if (candidates.length > 1) {
          return {
            ok: false,
            error: `ambiguous (stripOrder): ${candidates.length} candidates for "${stripped}" — ${names(candidates)}. Set games.uniplay_name_override to pick one.`,
            ambiguous: true,
            attempts,
          };
        }
      }
    }
  }

  // 4. Strip catalog side — the order carries the stripped form and
  // the catalog carries one or more country-suffixed variants.
  if (!item) {
    attempts.push({ strategy: "stripCatalog", slug: gameSlug });
    const candidates = byStripped.get(gameSlug) || [];
    if (candidates.length === 1) {
      item = candidates[0];
      matchedVia = "stripCatalog";
    } else if (candidates.length > 1) {
      return {
        ok: false,
        error: `ambiguous (stripCatalog): ${candidates.length} candidates for "${gameSlug}" — ${names(candidates)}. Set games.uniplay_name_override to pick one.`,
        ambiguous: true,
        attempts,
      };
    }
  }

  if (!item) {
    return {
      ok: false,
      error: `Game not found in UniPlay catalog: ${gameSlug} (tried ${attempts.length} strategies)`,
      attempts,
    };
  }

  const denom = (item.denom || []).find((d) => slugify(d.package) === denomSlug);
  if (!denom) {
    return {
      ok: false,
      error: `Denom not found: ${denomSlug} in ${item.name}`,
      attempts: [...attempts, { strategy: "denom", slug: denomSlug, matchedGame: item.name, matchedVia }],
    };
  }

  return { ok: true, item, denom, matchedVia, attempts };
}
