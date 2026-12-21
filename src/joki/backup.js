// ═══════════════════════════════════════════════════════════
// Backup harian tabel jsky_* (pengganti backupSpreadsheet lama) → JOKI_BACKUP_DIR
// (default /var/backups/skyra-joki; fallback ./backups/joki bila tidak bisa ditulis).
// JSON.gz izin 0600 (ada kontak pembeli), simpan 14 terakhir. Tidak pernah ikut git.
// jsky_credentials TIDAK dibackup isinya: hanya order_id + status purge (ciphertext dibuang),
// supaya salinan cadangan tidak memperpanjang umur kredensial melewati 7 hari.
// ═══════════════════════════════════════════════════════════
import { mkdir, readdir, unlink, writeFile, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

export const JOKI_BACKUP_TABLES = [
  ["jsky_workers", "id"],
  ["jsky_worker_whitelist", "email"],
  ["jsky_orders", "order_id"],
  ["jsky_proofs", "id"],
  // Foto tambahan per slot (migrasi 2026122101). Opsional: tabel belum ada → dilewati.
  ["jsky_proof_extras", "id", "*", true],
  ["jsky_rates", "service"],
  ["jsky_finance", "id"],
  ["jsky_payroll_paid", "month"],
  ["jsky_promo_rules", "rule_id"],
  ["jsky_blacklist", "id"],
  ["jsky_settings", "key"],
  ["jsky_credential_access", "id"],
  ["jsky_credentials", "order_id", "order_id, created_at, purge_after, purged_at"],
];
const KEEP = 14;
export const backupFileName = (now = new Date()) => `joki-${now.toISOString().replace(/[:.]/g, "-")}.json.gz`;
export const filesToPrune = (names, keep = KEEP) => names.filter((n) => /^joki-.*\.json\.gz$/.test(n)).sort().reverse().slice(keep);

async function dumpTable(db, table, order, cols = "*") {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).order(order).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

export async function backupJoki({ now = new Date(), db = null, env = process.env } = {}) {
  if (!db) ({ supabase: db } = await import("../supabase.js"));
  let dir = resolve(env.JOKI_BACKUP_DIR || "/var/backups/skyra-joki");
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch {
    dir = resolve("./backups/joki");
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  const out = { created_at: now.toISOString(), tables: {} };
  const counts = [];
  for (const [t, order, cols, optional] of JOKI_BACKUP_TABLES) {
    try {
      out.tables[t] = await dumpTable(db, t, order, cols || "*");
    } catch (e) {
      if (!optional || !/PGRST205|42P01|could not find the table|does not exist/i.test(String(e?.message || ""))) throw e;
      continue; // tabel opsional belum dibuat
    }
    counts.push(`${t.replace("jsky_", "")}=${out.tables[t].length}`);
  }
  const file = join(dir, backupFileName(now));
  await writeFile(file, gzipSync(Buffer.from(JSON.stringify(out))), { mode: 0o600 });
  await chmod(file, 0o600);
  for (const old of filesToPrune(await readdir(dir))) await unlink(join(dir, old)).catch(() => {});
  return { ok: true, message: `backup ${counts.join(" ")}`, file };
}
