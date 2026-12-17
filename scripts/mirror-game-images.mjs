#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// Sekali jalan: cerminkan SEMUA gambar game yang masih beralamat CDN supplier
// ke VPS (data/img-mirror) lalu ganti games.image_url ke alamat cermin.
// Sync katalog melakukan hal yang sama pelan-pelan (maks IMAGE_MIRROR_MAX_PER_RUN
// per putaran); script ini menyelesaikannya sekaligus.
//
// Pakai dari VPS:
//   cd ~/skyra-sync
//   node scripts/mirror-game-images.mjs --dry        # hanya hitung + daftar slug
//   node scripts/mirror-game-images.mjs              # kerjakan semua
//   node scripts/mirror-game-images.mjs --limit 10   # coba 10 dulu
//
// Aman diulang: file yang sudah ada tidak diunduh lagi, baris yang sudah
// dicerminkan dilewati. Game dengan image_locked tidak disentuh (hanya dilaporkan).
// ═══════════════════════════════════════════════════════════
import "dotenv/config";

const args = process.argv.slice(2);
const dry = args.includes("--dry");
const li = args.indexOf("--limit");
const limit = li >= 0 ? Number(args[li + 1]) : Infinity;
if (li >= 0 && !(Number.isInteger(limit) && limit > 0)) {
  console.error("--limit harus angka bulat > 0");
  process.exit(1);
}

try {
  const { supabase } = await import("../src/supabase.js");
  const { migrateSupplierImages, mirrorDir, publicBase } = await import("../src/image-mirror.js");
  console.log(`Cermin gambar game${dry ? " (DRY — tidak mengunduh, tidak menulis DB)" : ""}`);
  console.log(`  folder: ${mirrorDir()}\n  alamat: ${publicBase()}/img/g/…`);
  const r = await migrateSupplierImages({ supabase, dry, limit });
  if (dry) {
    console.log(`\nAkan dicerminkan: ${r.pending.length} game`);
    if (r.pending.length) console.log(`  ${r.pending.join(", ")}`);
  } else {
    if (r.failed.length) console.log(`\nGagal: ${r.failed.join(", ")}`);
    if (r.pending.length) console.log(`\nBelum dikerjakan (kena --limit): ${r.pending.length}`);
    if (r.sample) console.log(`\nCek satu dari luar VPS (harus 200 + content-type image/…):\n  curl -sI ${r.sample}`);
  }
  if (r.locked.length) console.log(`\n⚠️  Terkunci (image_locked) tapi masih alamat supplier, TIDAK diubah: ${r.locked.join(", ")}`);
  console.log(`\nRingkasan: ditemukan ${r.found} · dicerminkan ${r.mirrored.length} · gagal ${r.failed.length} · dilewati (terkunci) ${r.locked.length}${dry ? "" : ` · sisa ${r.pending.length}`}`);
  process.exit(0);
} catch (err) {
  console.error("FATAL:", err?.message || err);
  process.exit(1);
}
