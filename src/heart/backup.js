// ═══════════════════════════════════════════════════════════
// Backup mingguan tabel heart_* (pengganti backupSpreadsheet lama).
// Supabase sudah punya backup harian; ini salinan cadangan JSON.gz di VPS
// (HEART_BACKUP_DIR, default ./backups/heart), izin file 0600 (ada kontak
// pembeli), simpan 8 terakhir. Tidak pernah ikut git (.gitignore backups/).
// Kolom rahasia tidak ada di tabel heart_* (token bot di env, PIN tidak dibawa).
// ═══════════════════════════════════════════════════════════

import { mkdir, readdir, unlink, writeFile, chmod } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { supabase } from "../supabase.js";

export const HEART_BACKUP_TABLES = [
  ["heart_workers", "id"],
  ["heart_worker_whitelist", "email"],
  ["heart_worker_status_log", "id"],
  ["heart_orders", "order_id"],
  ["heart_deliveries", "id"],
  ["heart_legacy_logs", "id"],
  ["heart_sendall_claims", "claimed_at"],
  ["heart_payroll_adjustments", "id"],
  ["heart_payroll_months", "month"],
  ["heart_settings", "key"],
  ["heart_blacklist", "id"],
];
const KEEP = 8;

export function backupFileName(now = new Date()) {
  return `heart-${now.toISOString().replace(/[:.]/g, "-")}.json.gz`;
}
export function filesToPrune(names, keep = KEEP) {
  return names.filter((n) => /^heart-.*\.json\.gz$/.test(n)).sort().reverse().slice(keep);
}

async function dumpTable(table, order) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(table).select("*").order(order).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

export async function backupHeart(now = new Date()) {
  const dir = resolve(process.env.HEART_BACKUP_DIR || "./backups/heart");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const out = { created_at: now.toISOString(), tables: {} };
  const counts = [];
  for (const [t, order] of HEART_BACKUP_TABLES) {
    out.tables[t] = await dumpTable(t, order);
    counts.push(`${t.replace("heart_", "")}=${out.tables[t].length}`);
  }
  const file = join(dir, backupFileName(now));
  await writeFile(file, gzipSync(Buffer.from(JSON.stringify(out))), { mode: 0o600 });
  await chmod(file, 0o600);
  for (const old of filesToPrune(await readdir(dir))) await unlink(join(dir, old)).catch(() => {});
  return { ok: true, message: `backup ${counts.join(" ")}`, file };
}
