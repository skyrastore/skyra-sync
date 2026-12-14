// ═══════════════════════════════════════════════════════════
// Joki (Sky) MODE BAYANGAN — inti sinkron inkremental (Tahap A).
// Pola src/heart/shadow.js + migrasi 2026121503: hash per baris di
// jsky_sync_state, hanya baris berubah yang dikirim (batch kecil, aman untuk
// statement_timeout 8 dtk PostgREST), baris yang hilang dari sumber dihapus
// (HANYA baris legacy), lalu jsky_migrate_actual() dicocokkan dengan angka
// sumber lewat jsky_migrate_compare(). Selisih → ulang sekali dengan hash
// dikosongkan; masih selisih → throw.
//
// Penarikan snapshot dari Apps Script (joki_export), cron 30 menit, tombol
// "Sinkron sekarang" & penolakan aksi tulis saat JOKI_SHADOW=true → Tahap B.
// ═══════════════════════════════════════════════════════════
import * as M from "./migrate.js";
import { rowHash } from "../heart/shadow.js";
import { JOKI_DECISIONS } from "./migrate-decisions.js";

const VERIFIED = Symbol("jokiPlanVerified");

/**
 * Rencana + VERIFIKASI (murni, tanpa I/O) — pola heart planFromSnapshot.
 * Rekonsiliasi sheet→rencana, paritas payroll (port getPayrollMonthlyJoki) dan slot per order
 * wajib selisih 0; kalau tidak → throw (code 'reconcile') dan TIDAK ADA yang ditulis.
 */
export function planFromSnapshot(snap, opts = {}) {
  const decisions = "decisions" in opts ? opts.decisions : JOKI_DECISIONS;
  const plan = M.buildMigration(snap, decisions ? { decisions } : {});
  const v = M.verify(snap, plan);
  if (!v.ok) {
    const what = [
      ...v.reconcile.filter((r) => r.diff !== 0).map((r) => `${r.name}: ${r.diff}`),
      ...v.payroll.diffs.slice(0, 3).map((d) => `payroll ${d.worker} ${d.month} ${d.field}: ${d.diff}`),
      ...v.slots.mismatch.slice(0, 2).map((m) => `slot ${m.record}`),
    ].slice(0, 6).join("; ");
    const err = new Error(`rekonsiliasi tidak cocok — ${what}`);
    err.code = "reconcile";
    throw err;
  }
  Object.defineProperty(plan, VERIFIED, { value: true });
  return plan;
}
export const isVerifiedPlan = (plan) => !!plan?.[VERIFIED];

export const ROW_KEYS = {
  workers: (r) => r.name,
  orders: (r) => r.id,
  jsky_orders: (r) => r.order_id,
  proofs: (r) => r.legacy_key,
  finance: (r) => r.legacy_key,
};
export const SMALL_KINDS = ["rates", "promo_rules", "products"];
export const BATCH = { workers: 100, orders: 150, jsky_orders: 100, proofs: 400, finance: 300, delete: 500 };

async function rpc(db, fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data;
}

/** Rencana tulis (murni): baris berubah + kunci hilang per jenis. */
export function diffPlan(payload, state) {
  const out = { upsert: {}, remove: {}, replace: {} };
  for (const [kind, keyOf] of Object.entries(ROW_KEYS)) {
    const old = state[kind] || {};
    const seen = new Set();
    const rows = [];
    for (const r of payload[kind] || []) {
      const key = keyOf(r);
      if (key == null || key === "") throw new Error(`sinkron: baris ${kind} tanpa kunci`);
      if (seen.has(String(key))) throw new Error(`sinkron: kunci ${kind} dobel (${key})`);
      seen.add(String(key));
      const h = rowHash(r);
      // Worker selalu ditulis: sheet lama = sumber kebenaran status/open.
      if (kind === "workers" || old[key] !== h) rows.push({ ...r, _key: String(key), _hash: h });
    }
    out.upsert[kind] = rows;
    out.remove[kind] = Object.keys(old).filter((k) => !seen.has(k));
  }
  for (const kind of SMALL_KINDS) {
    const h = rowHash(payload[kind] || []);
    if ((state[kind] || {})["*"] !== h) out.replace[kind] = { rows: payload[kind] || [], hash: h };
  }
  return out;
}

async function applyDiff(db, d, batch, stats) {
  const up = async (kind) => {
    for (const part of M.chunk(d.upsert[kind] || [], batch[kind] || 200)) {
      await rpc(db, "jsky_sync_upsert", { p_kind: kind, p_rows: part });
      stats.upserted[kind] = (stats.upserted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  const del = async (kind) => {
    for (const part of M.chunk(d.remove[kind] || [], batch.delete)) {
      await rpc(db, "jsky_sync_delete", { p_kind: kind, p_keys: part });
      stats.deleted[kind] = (stats.deleted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  // Urutan menjaga FK: konfigurasi → worker → order → jsky_orders → (hapus dulu, lalu upsert) foto/finance
  // → order lama yang hilang dari sumber (setelah fotonya terhapus).
  for (const [kind, v] of Object.entries(d.replace)) {
    await rpc(db, "jsky_sync_replace", { p_kind: kind, p_rows: v.rows, p_hash: v.hash });
    stats.replaced.push(kind);
    stats.rpc++;
  }
  await up("workers");
  await up("orders");
  await up("jsky_orders");
  for (const kind of ["proofs", "finance"]) {
    await del(kind);
    await up(kind);
  }
  await del("jsky_orders");
}

/** Sinkron inkremental satu kali. Kembalikan { ok, actual, expected, writes, stats, retried }. */
export async function incrementalSync(db, plan, { batch = BATCH } = {}) {
  // Wajib lewat planFromSnapshot (rekonsiliasi + paritas payroll + slot = 0) sebelum menulis apa pun.
  if (!isVerifiedPlan(plan)) throw Object.assign(new Error("rencana belum diverifikasi — pakai planFromSnapshot(snapshot)"), { code: "unverified" });
  const payload = M.stagePayload(plan);
  const expected = payload.expected[0];
  await rpc(db, "jsky_sync_guard", {});
  const run = async () => {
    const state = {};
    for (const kind of [...Object.keys(ROW_KEYS), ...SMALL_KINDS]) state[kind] = (await rpc(db, "jsky_sync_state_get", { p_kind: kind })) || {};
    const d = diffPlan(payload, state);
    const stats = { upserted: {}, deleted: {}, replaced: [], rpc: 0 };
    await applyDiff(db, d, batch, stats);
    const actual = await rpc(db, "jsky_migrate_actual", {});
    const bad = await rpc(db, "jsky_migrate_compare", { p_act: actual, p_exp: expected });
    return { actual, stats, bad };
  };
  let r = await run();
  let retried = false;
  if (r.bad) {
    retried = true;
    await rpc(db, "jsky_sync_reset_state", {});
    r = await run();
  }
  if (r.bad) {
    const err = new Error(`verifikasi GAGAL →${r.bad}`);
    err.code = "verify";
    throw err;
  }
  const writes = Object.entries(r.stats.upserted).filter(([k]) => k !== "workers").reduce((a, [, b]) => a + b, 0) + Object.values(r.stats.deleted).reduce((a, b) => a + b, 0) + r.stats.replaced.length;
  return { ok: true, actual: r.actual, expected, writes, stats: r.stats, retried };
}
