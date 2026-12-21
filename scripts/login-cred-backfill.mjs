// Enkripsi password / backup code TEKS BIASA yang masih tersimpan di orders.custom_data
// (order sebelum enkripsi di browser) → ciphertext "lc1:" (src/login-cred.js), di tempat.
//
//   node scripts/login-cred-backfill.mjs            # DRY RUN (default): hanya hitung, tidak menulis
//   node scripts/login-cred-backfill.mjs --apply    # tulis
//
// Semua status ikut (order selesai biasanya sudah "•••" oleh trigger scrub → dilewati).
// Yang dicetak HANYA angka (jumlah order / nilai per game & status) — tidak pernah kode
// order bersama isi rahasia, dan tidak pernah isi rahasia. Butuh LOGIN_CRED_PRIVKEY di .env
// (kunci publik diturunkan darinya). Aman diulang: nilai yang sudah ciphertext dilewati.
import { isSecretKey, isLiveSecretValue, isLoginCipherText, loginPublicKeyB64, sealCustomData } from "../src/login-cred.js";

/** Rencana backfill untuk sekumpulan baris (murni, tanpa DB). */
export function planBackfill(rows, publicKey) {
  const updates = [];
  const counts = {};
  for (const r of rows || []) {
    const cd = r.custom_data && typeof r.custom_data === "object" && !Array.isArray(r.custom_data) ? r.custom_data : null;
    if (!cd) continue;
    const needs = Object.entries(cd).some(([k, v]) => isSecretKey(k) && isLiveSecretValue(v) && !isLoginCipherText(v));
    if (!needs) continue;
    const { data, changed } = sealCustomData(cd, r.game_slug, publicKey);
    if (!changed) continue;
    updates.push({ id: r.id, status: r.status, custom_data: data });
    const key = `${r.game_slug || "?"} / ${r.status || "?"}`;
    counts[key] = counts[key] || { orders: 0, values: 0 };
    counts[key].orders++;
    counts[key].values += changed;
  }
  return { updates, counts };
}

async function main() {
  await import("dotenv/config");
  const apply = process.argv.includes("--apply");
  const pub = loginPublicKeyB64();
  if (!pub) {
    console.error("LOGIN_CRED_PRIVKEY belum ada di .env — jalankan dulu: node scripts/login-cred-keys.mjs");
    process.exit(1);
  }
  const { supabase } = await import("../src/supabase.js");
  const rows = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await supabase.from("orders").select("id, status, game_slug, custom_data").order("created_at", { ascending: true }).range(from, from + 499);
    if (error) {
      console.error("Gagal membaca orders:", error.message);
      process.exit(1);
    }
    rows.push(...(data || []));
    if (!data || data.length < 500) break;
  }
  const { updates, counts } = planBackfill(rows, pub);
  console.log(`${apply ? "APPLY" : "DRY RUN"} — order dibaca: ${rows.length}, perlu dienkripsi: ${updates.length}`);
  for (const [k, c] of Object.entries(counts).sort()) console.log(`  ${k}: ${c.orders} order, ${c.values} nilai`);
  if (!apply) {
    console.log("Tidak ada yang ditulis. Jalankan dengan --apply untuk menulis.");
    return;
  }
  let ok = 0, skipped = 0, failed = 0;
  for (const u of updates) {
    // Status sama seperti saat dibaca (kalau berubah, trigger scrub mungkin sudah jalan) → lewati.
    // Baca ulang tepat sebelum menulis supaya perubahan lain di custom_data tidak tertimpa.
    const fresh = await supabase.from("orders").select("status, game_slug, custom_data").eq("id", u.id).maybeSingle();
    if (fresh.error) { failed++; continue; }
    if (!fresh.data || fresh.data.status !== u.status) { skipped++; continue; }
    const resealed = planBackfill([{ id: u.id, ...fresh.data }], pub).updates[0];
    if (!resealed) { skipped++; continue; }
    const { data, error } = await supabase.from("orders").update({ custom_data: resealed.custom_data }).eq("id", u.id).eq("status", u.status).select("id");
    if (error) failed++;
    else if (!data || data.length === 0) skipped++;
    else ok++;
  }
  console.log(`Selesai: ${ok} order dienkripsi, ${skipped} dilewati (status berubah), ${failed} gagal.`);
  if (skipped || failed) console.log("Jalankan ulang (aman diulang) untuk sisa yang dilewati/gagal.");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
