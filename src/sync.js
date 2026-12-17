// ═══════════════════════════════════════════════════════════
// Skyra Sync — Fetch UniPlay catalog, upsert to Supabase
// ═══════════════════════════════════════════════════════════

import { getDTU, getVoucher, getPPOB, getSaldo } from "./uniplay.js";
import { supabase } from "./supabase.js";
import { resolveGameImageUrl, maxPerRun } from "./image-mirror.js";

const MARKUP = Number(process.env.MARKUP_PCT || "2.5") / 100; // default 2.5%

// Helper: slug from name
function slugify(str) {
  return String(str)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

// Helper: calc sell price with markup, rounded to nearest 50
function sellPrice(cost) {
  const n = Math.ceil(Number(cost) * (1 + MARKUP));
  return Math.ceil(n / 50) * 50; // round up to nearest 50 rupiah
}

// ─────────────────────────────────────────────
// Sync one category (DTU / Voucher / PPOB)
// ─────────────────────────────────────────────
async function syncCategory(categoryLabel, fetcher, category, imageDeps = {}) {
  console.log(`\n──── Syncing ${categoryLabel} ────`);
  const list = await fetcher();
  console.log(`✓ Fetched ${list.length} items from UniPlay`);

  const syncedGameIds = new Set();
  const syncedProductIds = new Set();
  let newGames = 0, updatedGames = 0, unchangedGames = 0, newProducts = 0, updatedProducts = 0, unchangedProducts = 0;
  let skippedHidden = 0;

  // ops_hidden_items is the admin's hide list. Anything with
  // restored_at IS NULL is still hidden and sync must not resurrect it.
  // Previously the product upsert unconditionally sent is_available:true,
  // which flipped hidden rows back on at the next cron tick.
  const { data: hiddenRows } = await supabase
    .from("ops_hidden_items")
    .select("item_type, item_id")
    .is("restored_at", null);
  const hiddenGameIds = new Set((hiddenRows || []).filter((r) => r.item_type === "game").map((r) => r.item_id));
  const hiddenProductIds = new Set((hiddenRows || []).filter((r) => r.item_type === "product").map((r) => r.item_id));

  // Pre-fetch current state of every game and product we may touch this cycle,
  // so we can skip no-op writes. Each skipped upsert is one less Supabase log
  // entry — the diff before this change was blowing through Free-tier log
  // ingestion (~180k product writes/day of mostly identical rows).
  const allSlugs = list.map((item) => `${category}-${slugify(item.name)}`);
  const { data: existingGames } = await supabase
    .from("games")
    .select("id, slug, name, publisher, image_url, category, image_locked")
    .in("slug", allSlugs);
  const existingGameBySlug = new Map((existingGames || []).map((g) => [g.slug, g]));

  const selectProducts = (cols) =>
    supabase
      .from("products")
      .select(cols)
      .eq("supplier", "uniplay")
      .in("game_id", (existingGames || []).map((g) => g.id));
  // admin_hidden: admin-panel migration; fall back if not applied yet.
  let { data: existingProducts, error: existingProdErr } = await selectProducts(
    "id, game_id, supplier_sku, name, price_idr, cost_idr, is_available, admin_hidden",
  );
  if (existingProdErr && /admin_hidden/.test(existingProdErr.message || "")) {
    ({ data: existingProducts } = await selectProducts("id, game_id, supplier_sku, name, price_idr, cost_idr, is_available"));
  }
  const existingProductBySku = new Map((existingProducts || []).map((p) => [p.supplier_sku, p]));

  for (const item of list) {
    // 1. UPSERT game
    const gameSlug = `${category}-${slugify(item.name)}`;
    const existingGame = existingGameBySlug.get(gameSlug);

    const gameData = {
      slug: gameSlug,
      name: item.name,
      publisher: item.publisher || null,
      icon_emoji: "🎮",
      // Gambar supplier TIDAK pernah disimpan mentah (nama supplier bocor lewat
      // alamat gambar): dicerminkan dulu ke VPS. Gagal / jatah habis → nilai
      // lama dipertahankan (game baru: null → web pakai emoji), dicoba lagi
      // di putaran berikutnya. Baris lama beralamat supplier ikut dimigrasi di sini.
      image_url: await resolveGameImageUrl(
        { upstream: item.image || null, existing: existingGame?.image_url || null, locked: existingGame?.image_locked === true },
        imageDeps,
      ),
      color_theme: "default",
      category,
      // Don't populate instructions from publisher website — it's noise on game page.
      // Leave null, use frontend's static badge instead.
      instructions: null,
      is_active: true,
      is_featured: false,
      sort_order: 0,
    };

    // Only seed input_fields/input_type on FIRST INSERT (default generic
    // template). Admin will later edit via SQL to match UniPlay's actual
    // form schema (see scripts/build-updates.mjs).
    if (!existingGame) {
      gameData.input_type = category === "voucher" ? "none" : "user_id";
      if (category === "voucher") {
        gameData.input_fields = [];
      } else if (category === "ppob") {
        // PPOB (Pulsa, E-Wallet, Token PLN): one field, no server. The
        // customer types a phone number (for pulsa / e-wallet) or a meter
        // number (for Token PLN) — the number is pure digits, so the
        // mobile keyboard should open as a numeric keypad.
        gameData.input_fields = [
          { key: "user_id", label: "Phone / Meter Number", type: "tel", required: true, placeholder: "Enter phone or meter number", inputmode: "numeric" },
        ];
      } else {
        gameData.input_fields = [
          { key: "user_id", label: "User ID", type: "text", required: true, placeholder: "Enter User ID" },
          { key: "server_id", label: "Server ID (optional)", type: "text", required: false },
        ];
      }
    }

    // Games carry admin-edited copy (name rewrites, sort_order inside picker
    // groups, instructions in English, input_fields with locked/select
    // customizations, group_slug). UniPlay sync must NOT clobber those on
    // every poll — insert full gameData on first-see only; on subsequent
    // polls update just the "upstream wins" fields (publisher + image_url
    // + category). Never touch name / sort_order / instructions / input_fields.
    let upsertedGame;
    if (!existingGame) {
      const { data: g, error: gameErr } = await supabase
        .from("games")
        .insert(gameData)
        .select("id")
        .single();
      if (gameErr) {
        console.error(`  ✗ Game insert error (${item.name}):`, gameErr.message);
        continue;
      }
      upsertedGame = g;
      newGames++;
    } else {
      // Admin-locked image: honor games.image_locked. When set, publisher
      // and category still follow UniPlay (they're factual metadata), but
      // the image stays as whatever the admin uploaded — we never clobber
      // it with the upstream value, and an upstream image change alone
      // doesn't count as "changed" for the write-skip optimization.
      const imageLocked = existingGame.image_locked === true;
      const upstreamChanged =
        (existingGame.publisher || null) !== gameData.publisher ||
        (!imageLocked && (existingGame.image_url || null) !== gameData.image_url) ||
        existingGame.category !== gameData.category;
      if (upstreamChanged) {
        const updatePatch = {
          publisher: gameData.publisher,
          category: gameData.category,
        };
        // Hanya ditulis kalau memang berubah: baris lama yang masih beralamat
        // supplier (cermin belum berhasil) tidak ditulis ulang.
        if (!imageLocked && (existingGame.image_url || null) !== gameData.image_url) {
          updatePatch.image_url = gameData.image_url;
        }
        const { error: gameErr } = await supabase
          .from("games")
          .update(updatePatch)
          .eq("id", existingGame.id);
        if (gameErr) {
          console.error(`  ✗ Game update error (${item.name}):`, gameErr.message);
          continue;
        }
        updatedGames++;
      } else {
        unchangedGames++;
      }
      upsertedGame = { id: existingGame.id };
    }
    syncedGameIds.add(upsertedGame.id);

    // 2. UPSERT products (denom)
    // supplier_sku = stable NAME-based key: slugify(game_name)--slugify(denom_name)
    // Reason: UniPlay API returns encoded tokens as item.id / denom.id that
    // ROTATE per API call (not stable identifiers). Fulfill engine must call
    // getDTU fresh to resolve current ids at order time.
    const seenSkus = new Set();
    for (const denom of item.denom || []) {
      if (!denom.package) continue;
      const compositeSku = `${slugify(item.name)}--${slugify(denom.package)}`;
      if (seenSkus.has(compositeSku)) continue;
      seenSkus.add(compositeSku);

      const cost = Number(denom.price);
      const sell = sellPrice(cost);

      const curProd = existingProductBySku.get(compositeSku);

      // Admin hid this product via ops_hidden_items — keep it hidden.
      // Without this, the unconditional is_available:true below would
      // flip it back on at every 15-minute cron tick.
      // Same for the admin panel toggle (products.admin_hidden).
      if (curProd && (hiddenProductIds.has(curProd.id) || curProd.admin_hidden)) {
        syncedProductIds.add(curProd.id);
        skippedHidden++;
        continue;
      }

      const productData = {
        game_id: upsertedGame.id,
        name: denom.package,
        amount: null,
        unit: null,
        price_idr: sell,
        cost_idr: cost,
        supplier: "uniplay",
        supplier_sku: compositeSku,
        notes: `[uniplay/${category}] ${item.name}`,
        is_hot: false,
        is_available: true,
        sort_order: 0,
      };

      // Skip write if the UniPlay catalog says the same price + name as what's
      // already in the DB. Most sync cycles leave the vast majority of products
      // untouched; this is the single biggest log-volume reduction.
      if (
        curProd &&
        curProd.game_id === productData.game_id &&
        curProd.name === productData.name &&
        Number(curProd.price_idr) === Number(productData.price_idr) &&
        Number(curProd.cost_idr || 0) === Number(productData.cost_idr || 0) &&
        !!curProd.is_available === !!productData.is_available
      ) {
        syncedProductIds.add(curProd.id);
        unchangedProducts++;
        continue;
      }

      // Upsert by (supplier, supplier_sku) — needs unique index
      const { data: upserted, error } = await supabase
        .from("products")
        .upsert(productData, {
          onConflict: "supplier,supplier_sku",
          ignoreDuplicates: false,
        })
        .select("id, created_at")
        .single();

      if (error) {
        console.error(`  ✗ Product error (${denom.package}):`, error.message);
        continue;
      }
      syncedProductIds.add(upserted.id);
      const isNew = new Date(upserted.created_at) > new Date(Date.now() - 60000);
      if (isNew) newProducts++; else updatedProducts++;
    }
  }

  // 3. Mark stale products (uniplay, not in sync anymore) as unavailable
  const { data: allUniplayProducts } = await supabase
    .from("products")
    .select("id, game_id")
    .eq("supplier", "uniplay")
    .in("game_id", [...syncedGameIds]);

  let marked = 0;
  if (allUniplayProducts) {
    const stale = allUniplayProducts.filter((p) => !syncedProductIds.has(p.id));
    if (stale.length > 0) {
      const { error } = await supabase
        .from("products")
        .update({ is_available: false })
        .in("id", stale.map((p) => p.id));
      if (!error) marked = stale.length;
    }
  }

  console.log(`  📦 Games: +${newGames} new, ~${updatedGames} updated, ⚡ ${unchangedGames} unchanged`);
  console.log(`  🎫 Products: +${newProducts} new, ~${updatedProducts} updated, ⚡ ${unchangedProducts} unchanged, ❌ ${marked} marked unavailable, 🙈 ${skippedHidden} hidden (ops_hidden_items)`);

  return { newGames, updatedGames, newProducts, updatedProducts, marked, skippedHidden };
}

// ─────────────────────────────────────────────
// Main sync entry point
// ─────────────────────────────────────────────
export async function runSync() {
  const startTime = Date.now();
  console.log("\n════════════════════════════════════");
  console.log(`🔄 Skyra Sync started: ${new Date().toISOString()}`);
  console.log(`   Markup: +${(MARKUP * 100).toFixed(1)}%`);
  console.log("════════════════════════════════════");

  try {
    // Check saldo first
    const saldo = await getSaldo();
    console.log(`💰 UniPlay Saldo: Rp ${saldo.toLocaleString("id-ID")}`);

    // Jatah unduhan gambar baru per putaran (dibagi 3 kategori) supaya CDN
    // supplier tidak dihajar sekaligus; sisanya menyusul di putaran berikutnya.
    const imageDeps = { budget: { left: maxPerRun() } };

    // Sync all 3 categories
    const dtuResult = await syncCategory("DTU (Game)", getDTU, "mobile", imageDeps);
    const voucherResult = await syncCategory("Voucher", getVoucher, "voucher", imageDeps);
    const ppobResult = await syncCategory("PPOB", getPPOB, "ppob", imageDeps);
    if (imageDeps.budget.deferred) console.log(`🖼️  Cermin gambar: ${imageDeps.budget.deferred} ditunda ke putaran berikutnya (jatah ${maxPerRun()}/putaran)`);

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n✅ Sync complete in ${elapsed}s`);
    console.log("════════════════════════════════════\n");

    return { success: true, saldo, dtu: dtuResult, voucher: voucherResult, ppob: ppobResult, elapsed };
  } catch (err) {
    console.error("\n❌ Sync FAILED:", err.message);
    console.error(err.stack);
    return { success: false, error: err.message };
  }
}

// Allow running directly: `node src/sync.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  runSync().then(() => process.exit(0));
}
