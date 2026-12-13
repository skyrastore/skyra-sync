// ═══════════════════════════════════════════════════════════
// Heart MODE BAYANGAN — sinkron data dari sheet Heart lama ke Supabase.
//
// Keputusan owner 13/12: panel Heart (admin + worker) dibuka sekarang dengan
// data asli, tetapi sistem lama TETAP jadi sumber kebenaran (pembeli order &
// worker kirim di sistem lama) sampai owner yakin, lalu cutover.
//
// Alur satu kali sinkron (tiap 30 menit + tombol admin "Sinkron sekarang"):
//   1. Tarik snapshot read-only lewat Apps Script LPH (action heart_export,
//      env APPS_SCRIPT_URL + APPS_SCRIPT_SECRET yang sama dengan sheet-sync).
//   2. buildMigration + keputusan owner (migrate-decisions) + rekonsiliasi.
//      Rekonsiliasi/paritas payroll tidak cocok → BERHENTI, Supabase tidak
//      disentuh.
//   3. SINKRON INKREMENTAL (migrasi 2026121309): hash per baris disimpan di
//      heart_sync_state; hanya baris yang berubah di-upsert (batch kecil, tiap
//      RPC jauh di bawah statement_timeout 8 dtk), baris yang hilang dari
//      sumber dihapus (HANYA baris legacy). Order yang tidak berubah tidak
//      disentuh → reviews/order_cost_ledger tidak ter-cascade, wallet_tx/
//      vouchers_claimed/admin_audit_log tidak ter-null, user_id tetap.
//      Lalu heart_migrate_actual() dicocokkan dengan angka sumber; selisih →
//      ulang sekali dengan hash dikosongkan (upsert semua, tetap tanpa hapus),
//      masih selisih → gagal + peringatan.
//   4. Catat status di heart_settings (shadow_*). Audit hanya bila angka
//      berubah / dipicu admin; peringatan panel gagal maks. 1× per 6 jam.
// Tidak pernah mengirim Telegram/WA/email (notify.call diam di mode bayangan).
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import * as M from "./migrate.js";
import { OWNER_DECISIONS } from "./migrate-decisions.js";
import { heartShadow } from "./enabled.js";

export const SHADOW_TABS = ["MASTER_ORDERS", "Archive_Orders", "DeliveryLogs_MASTER", "Archive_Logs", "InstantQueue", "SpecialQueue", "RegulerQueue", "EventQueue", "Workers", "WorkerRates", "WorkerFinance"];
export const SAFE_SETTING_KEYS = ["Store Open", "Testing Mode", "Sky Reset Hour", "Blacklist", "Resigned Names"];
const SAFE_SETTING_RE = /^(Worker \w+ Status|Heart Group \w+ URL)$/;
const ALERT_EVERY_MS = 6 * 3600 * 1000;
// Angka yang dibandingkan untuk memutuskan perlu audit atau tidak.
const AUDIT_KEYS = ["orders", "heart_orders", "sum_sent", "running", "deliveries", "deliveries_amount", "adjustments", "omzet_idr"];

export async function fetchHeartSnapshot({ fetchImpl = fetch, env = process.env } = {}) {
  const url = env.APPS_SCRIPT_URL;
  const key = env.APPS_SCRIPT_SECRET;
  if (!url || !key) throw new Error("APPS_SCRIPT_URL / APPS_SCRIPT_SECRET belum di-set");
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "heart_export", key, tabs: SHADOW_TABS, settings: SAFE_SETTING_KEYS }),
    redirect: "follow",
  });
  const data = await res.json();
  if (!data || data.error || data.ok === false) throw new Error(`Apps Script: ${data?.error || data?.message || "respons tidak valid"}`);
  const snap = data.tabs || {};
  for (const t of ["MASTER_ORDERS", "DeliveryLogs_MASTER", "Workers", "WorkerFinance"]) if (!Array.isArray(snap[t])) throw new Error(`snapshot: tab ${t} tidak ada`);
  // Filter ulang di VPS: hanya kunci Settings yang aman (tanpa PIN/token/akun bayar).
  snap.Settings_safe = Object.fromEntries(Object.entries(data.settings || {}).filter(([k]) => SAFE_SETTING_KEYS.includes(k) || SAFE_SETTING_RE.test(k)));
  return snap;
}

// Rencana + cek rekonsiliasi (murni, tanpa I/O) — dipakai sinkron & tes.
export function planFromSnapshot(snap, opts = {}) {
  const decisions = "decisions" in opts ? opts.decisions : OWNER_DECISIONS;
  const plan = M.buildMigration(snap, decisions ? { decisions } : {});
  const bad = M.reconcile(snap, plan).filter((r) => r.diff !== 0);
  const parity = M.payrollParity(plan).filter((p) => p.diff !== 0);
  if (bad.length || parity.length) {
    const what = [...bad.map((r) => `${r.name}: ${r.diff}`), ...parity.slice(0, 3).map((p) => `payroll ${p.worker} ${p.month}: ${p.diff}`)].slice(0, 6).join("; ");
    const err = new Error(`rekonsiliasi tidak cocok — ${what}`);
    err.code = "reconcile";
    throw err;
  }
  return plan;
}

export async function stageAndCommitShadow(db, plan, { currentMonth } = {}) {
  const payload = M.stagePayload(plan, currentMonth ? { currentMonth } : {});
  const r0 = await db.rpc("heart_migrate_reset_stage");
  if (r0?.error) throw new Error(`reset stage: ${r0.error.message}`);
  for (const [kind, rows] of Object.entries(payload)) {
    const chunks = M.chunk(rows, kind === "deliveries" || kind === "legacy_logs" ? 500 : 300);
    for (let i = 0; i < chunks.length; i++) {
      const { error } = await db.from("heart_migration_stage").insert({ kind, seq: i, payload: chunks[i] });
      if (error) throw new Error(`stage ${kind}#${i}: ${error.message}`);
    }
  }
  const { data, error } = await db.rpc("heart_migrate_commit", { p_quiet: true });
  if (error) throw new Error(`commit: ${error.message}`);
  return data;
}

// ── Sinkron inkremental ──────────────────────────────────────────────
// Jenis per-baris: kunci stabil → upsert hanya yang hash-nya berubah.
export const ROW_KEYS = {
  workers: (r) => r.name,
  orders: (r) => r.id,
  heart_orders: (r) => r.order_id,
  deliveries: (r) => r.legacy_key,
  legacy_logs: (r) => r.legacy_key,
  adjustments: (r) => r.legacy_key,
};
// Jenis kecil: diganti utuh bila hash jenisnya berubah.
export const SMALL_KINDS = ["status_log", "payroll_months", "settings", "blacklist"];
// Ukuran batch per RPC (diukur dengan snapshot asli: ≤ ±1 dtk per batch).
export const BATCH = { workers: 100, orders: 150, heart_orders: 150, deliveries: 400, legacy_logs: 400, adjustments: 300, delete: 500 };

export function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}
export function rowHash(row) {
  return crypto.createHash("sha1").update(stableStringify(row)).digest("hex");
}

async function rpc(db, fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data;
}

const EXACT_KEYS = ["orders", "heart_orders", "deliveries", "deliveries_amount", "legacy_logs", "adjustments", "sum_sent", "running"];
const MONEY_KEYS = ["deliveries_wage", "adjustments_idr", "omzet_idr"];
/** Bandingkan heart_migrate_actual() dengan angka sumber (sama seperti cek di SQL commit). */
export function compareActual(act, exp) {
  const bad = [];
  for (const k of EXACT_KEYS) if (Number(act?.[k]) !== Number(exp?.[k])) bad.push(`${k}: harap ${exp?.[k]}, DB ${act?.[k]}`);
  for (const k of MONEY_KEYS) if (Math.abs(Number(act?.[k]) - Number(exp?.[k])) > 1) bad.push(`${k}: harap ${exp?.[k]}, DB ${act?.[k]}`);
  for (const [k, v] of Object.entries(exp?.wage_by_worker_month || {})) {
    const got = Number(act?.wage_by_worker_month?.[k] || 0);
    if (Math.abs(got - Number(v)) > 1) bad.push(`upah ${k}: harap ${v}, DB ${got}`);
  }
  return bad;
}

/** Hitung rencana tulis (murni): baris berubah + kunci hilang per jenis. */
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
      // Worker (beberapa baris) selalu ditulis: sheet lama = sumber kebenaran limit/status/upah.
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
      await rpc(db, "heart_sync_upsert", { p_kind: kind, p_rows: part });
      stats.upserted[kind] = (stats.upserted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  const del = async (kind) => {
    for (const part of M.chunk(d.remove[kind] || [], batch.delete)) {
      await rpc(db, "heart_sync_delete", { p_kind: kind, p_keys: part });
      stats.deleted[kind] = (stats.deleted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  // Urutan menjaga FK: worker → order → heart_orders → (hapus dulu, lalu upsert) kiriman/log/penyesuaian
  // → jenis kecil → order lama yang hilang dari sumber (setelah kiriman & lognya terhapus/terlepas).
  await up("workers");
  await up("orders");
  await up("heart_orders");
  for (const kind of ["deliveries", "legacy_logs", "adjustments"]) {
    await del(kind);
    await up(kind);
  }
  for (const [kind, v] of Object.entries(d.replace)) {
    await rpc(db, "heart_sync_replace", { p_kind: kind, p_rows: v.rows, p_hash: v.hash });
    stats.replaced.push(kind);
    stats.rpc++;
  }
  await del("heart_orders");
}

/**
 * Sinkron inkremental satu kali. Kembalikan { ok, actual, expected, writes }.
 * Selisih rekonsiliasi → ulang sekali dengan hash dikosongkan; masih selisih → throw.
 */
export async function incrementalSync(db, plan, { currentMonth, batch = BATCH } = {}) {
  const payload = M.stagePayload(plan, currentMonth ? { currentMonth } : {});
  const expected = payload.expected[0];
  await rpc(db, "heart_sync_guard", {});
  const run = async () => {
    const state = {};
    for (const kind of [...Object.keys(ROW_KEYS), ...SMALL_KINDS]) state[kind] = (await rpc(db, "heart_sync_state_get", { p_kind: kind })) || {};
    const d = diffPlan(payload, state);
    const stats = { upserted: {}, deleted: {}, replaced: [], rpc: 0 };
    await applyDiff(db, d, batch, stats);
    const actual = await rpc(db, "heart_migrate_actual", {});
    return { actual, stats, bad: compareActual(actual, expected) };
  };
  let r = await run();
  let retried = false;
  if (r.bad.length) {
    retried = true;
    await rpc(db, "heart_sync_reset_state", {});
    r = await run();
  }
  if (r.bad.length) {
    const err = new Error(`verifikasi GAGAL → ${r.bad.slice(0, 5).join("; ")}`);
    err.code = "verify";
    throw err;
  }
  const writes = Object.entries(r.stats.upserted).filter(([k]) => k !== "workers").reduce((a, [, b]) => a + b, 0) + Object.values(r.stats.deleted).reduce((a, b) => a + b, 0) + r.stats.replaced.length;
  return { ok: true, actual: r.actual, expected, writes, stats: r.stats, retried };
}

let running = null;

async function readShadowSettings(db) {
  const { data } = await db.from("heart_settings").select("key, value").like("key", "shadow_%");
  return Object.fromEntries((data || []).map((r) => [r.key, r.value]));
}
async function writeShadowSettings(db, kv) {
  const now = new Date().toISOString();
  const rows = Object.entries(kv).map(([key, value]) => ({ key, value: value == null ? null : String(value), updated_at: now }));
  if (rows.length) await db.from("heart_settings").upsert(rows);
}

export function shortActual(actual) {
  const a = actual || {};
  return Object.fromEntries(AUDIT_KEYS.map((k) => [k, a[k] ?? null]));
}

// Satu kali sinkron. Aman dipanggil bersamaan (yang kedua ikut menunggu hasil
// yang pertama). deps untuk tes: { db, fetchImpl, env, recordAlert, now }.
export async function runShadowSync({ label = "manual", actor = null, deps = {} } = {}) {
  if (running) return running;
  running = (async () => {
    const env = deps.env || process.env;
    const db = deps.db || (await import("../supabase.js")).supabase;
    const now = deps.now ? deps.now() : new Date();
    const prev = await readShadowSettings(db).catch(() => ({}));
    const t0 = Date.now();
    try {
      const snap = deps.snapshot || (await fetchHeartSnapshot({ fetchImpl: deps.fetchImpl, env }));
      const plan = planFromSnapshot(snap, "decisions" in deps ? { decisions: deps.decisions } : {});
      const res = await incrementalSync(db, plan);
      const actual = shortActual(res?.actual);
      const changed = prev.shadow_last_actual !== JSON.stringify(actual);
      await writeShadowSettings(db, {
        shadow_last_sync_at: now.toISOString(),
        shadow_last_ok_at: now.toISOString(),
        shadow_last_error: "",
        shadow_last_actual: JSON.stringify(actual),
      });
      if (changed || actor) {
        await db.from("admin_audit_log").insert({
          admin_user_id: actor?.user_id || null,
          admin_label: actor?.label || "mode bayangan",
          source: "heart_shadow",
          action: "heart_shadow_sync",
          after: { label, actual, writes: res.writes, retried: res.retried, ms: Date.now() - t0 },
        });
      }
      return { ok: true, message: `Sinkron OK (${actual.heart_orders} order, ${actual.running} berjalan, ${res.writes} baris berubah, ${((Date.now() - t0) / 1000).toFixed(1)} dtk)`, data: { actual, changed, writes: res.writes, stats: res.stats, at: now.toISOString() } };
    } catch (e) {
      const msg = String(e?.message || e).slice(0, 300);
      await writeShadowSettings(db, { shadow_last_sync_at: now.toISOString(), shadow_last_error: msg }).catch(() => {});
      const lastAlert = Date.parse(prev.shadow_last_alert_at || "") || 0;
      if (now.getTime() - lastAlert > ALERT_EVERY_MS) {
        try {
          const rec = deps.recordAlert || (await import("../admin-alerts.js")).recordAlert;
          await rec(`Sinkron Heart (mode bayangan) gagal: ${msg}. Data panel Heart memakai hasil sinkron terakhir yang berhasil.`, { kind: "heart_shadow", level: "important", title: "Sinkron Heart (mode bayangan) gagal" });
          await writeShadowSettings(db, { shadow_last_alert_at: now.toISOString() });
        } catch {}
      }
      return { ok: false, message: `Sinkron gagal: ${msg}`, data: { at: now.toISOString() } };
    }
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

export async function shadowStatus(db) {
  if (!heartShadow()) return { on: false };
  const s = await readShadowSettings(db).catch(() => ({}));
  return { on: true, last_sync_at: s.shadow_last_sync_at || null, last_ok_at: s.shadow_last_ok_at || null, last_error: s.shadow_last_error || null };
}
