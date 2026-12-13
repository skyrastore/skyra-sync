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
//   3. Isi staging lalu heart_migrate_commit(p_quiet := true) — satu transaksi:
//      verifikasi gagal = rollback total, data sinkron sebelumnya tetap.
//   4. Catat status di heart_settings (shadow_*). Audit hanya bila angka
//      berubah / dipicu admin; peringatan panel gagal maks. 1× per 6 jam.
// Tidak pernah mengirim Telegram/WA/email (notify.call diam di mode bayangan).
// ═══════════════════════════════════════════════════════════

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
      const res = await stageAndCommitShadow(db, plan);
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
          after: { label, actual, ms: Date.now() - t0 },
        });
      }
      return { ok: true, message: `Sinkron OK (${actual.heart_orders} order, ${actual.running} berjalan, ${((Date.now() - t0) / 1000).toFixed(1)} dtk)`, data: { actual, changed, at: now.toISOString() } };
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
