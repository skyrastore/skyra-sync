// Tes DB Joki TIDAK boleh diam-diam dilewati bila migrasi marketplace tidak ada (CI menipu).
// Migrasi dibaca dari JOKI_MIGRATION_DIR (default ../skyra-marketplace/supabase). Bila tidak ada →
// satu tes GAGAL dengan pesan jelas; tes DB lain ditandai skip. Lewati sengaja: JOKI_ALLOW_NO_DB=1.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export const JOKI_DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");

export async function jokiDbSkip(need = "2026121504_jsky_tahap_b.sql") {
  let PGlite = null;
  try {
    ({ PGlite } = await import("@electric-sql/pglite"));
  } catch {}
  const file = path.join(JOKI_DIR, "migrations", need);
  const missing = !PGlite ? "PGlite (devDependency) tidak terpasang — jalankan npm ci" : !fs.existsSync(file) ? `migrasi ${need} tidak ditemukan di ${JOKI_DIR} — clone skyra-marketplace (cabang yang sama) di sebelah repo ini atau set JOKI_MIGRATION_DIR` : null;
  if (!missing) return false;
  if (process.env.JOKI_ALLOW_NO_DB === "1") return missing;
  test(`tes DB Joki butuh migrasi (${need})`, () => assert.fail(missing));
  return missing;
}
