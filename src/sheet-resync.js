// ═══════════════════════════════════════════════════════════
// Pengulang sinkron Sheet (owner 22/12/2026).
//
// pushOrderToSheet() itu best-effort: kalau Apps Script gagal/timeout, status di
// ORDER WEB / ORDER BY MANUAL tertinggal diam-diam (22/12: 8 order web "done" masih
// "paid" di sheet, 1 order manual tidak masuk sama sekali).
//
// Cara kerja:
//   - Setiap push yang berhasil dicatat di order_sheet_sync.synced_status.
//   - Tiap 10 menit: order berbayar 14 hari terakhir yang statusnya ≠ synced_status
//     dikirim ulang (upsert, aman diulang). Gagal 5× → satu peringatan di panel.
//   - Order manual yang barisnya BELUM pernah terkonfirmasi di sheet (manual_ref masih
//     sama dengan kode order) TIDAK dikirim ulang otomatis — bisa jadi barisnya sudah
//     tertulis tapi balasannya hilang, dan kirim ulang akan membuat baris dobel.
//     Cukup satu peringatan; owner cek lalu klik "Kirim ulang ke Sheet".
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";

export const RESYNC_INTERVAL_MS = Number(process.env.SHEET_RESYNC_INTERVAL_MS || 10 * 60 * 1000);
export const RESYNC_WINDOW_DAYS = 14;
export const RESYNC_SETTLE_MS = 5 * 60 * 1000;
export const RESYNC_MAX_ATTEMPTS = 5;
export const RESYNC_MAX_PER_TICK = 10;

const isManual = (o) => o?.order_source === "manual";
// Order panel yang barisnya belum pernah dikonfirmasi sheet (lihat pushManualOrderToSheet).
export const manualRowUnconfirmed = (o) =>
  isManual(o) && o?.manual_meta?.origin !== "sheet" && (!o?.manual_ref || String(o.manual_ref) === String(o.order_code));

// Dipanggil setelah push berhasil (termasuk "skipped": order yang memang tidak ke sheet).
export async function markSheetSynced(orderId, status, deps = {}) {
  if (!orderId || !status) return;
  const db = deps.supabase || supabase;
  try {
    const { error } = await db.from("order_sheet_sync").upsert(
      { order_id: orderId, synced_status: String(status), attempts: 0, alerted_at: null, updated_at: new Date().toISOString() },
      { onConflict: "order_id" },
    );
    if (error) console.warn("[sheet-resync] catat sinkron gagal:", error.message);
  } catch (e) {
    console.warn("[sheet-resync] catat sinkron error:", e?.message || e);
  }
}

// Keputusan untuk satu order. Murni, supaya mudah dites.
//   "ok"     : sudah sinkron
//   "push"   : kirim ulang
//   "alert"  : jangan kirim, beri satu peringatan
//   "silent" : sudah diperingatkan, diam
export function resyncDecision(order, sync) {
  // Order manual lama hasil impor dari sheet: sheet adalah sumbernya, tidak ditulis balik di sini.
  if (isManual(order) && order?.manual_meta?.origin === "sheet") return "ok";
  if (sync && sync.synced_status === String(order.status)) return "ok";
  const alerted = !!sync?.alerted_at;
  if (manualRowUnconfirmed(order)) return alerted ? "silent" : "alert";
  if ((Number(sync?.attempts) || 0) >= RESYNC_MAX_ATTEMPTS) return alerted ? "silent" : "alert";
  return "push";
}

export function resyncAlertText(order) {
  const where = isManual(order) ? "INTERNAL › ORDER BY MANUAL" : "ORDER WEB";
  const how = isManual(order)
    ? "Cek dulu apakah barisnya sudah ada di sheet. Kalau belum: buka order › Kirim ulang ke Sheet."
    : "Sinkron otomatis sudah dicoba beberapa kali. Cek baris order ini di sheet.";
  return `⚠️ <b>Sheet belum ikut</b> — <code>${order.order_code}</code> berstatus ${order.status} di web, tapi belum tercatat begitu di ${where}.\n${how}`;
}

async function defaultLoad(db, now) {
  const since = new Date(now - RESYNC_WINDOW_DAYS * 86400_000).toISOString();
  const settled = new Date(now - RESYNC_SETTLE_MS).toISOString();
  const { data: orders, error } = await db
    .from("orders")
    .select("id, order_code, status, order_source, manual_ref, manual_meta, updated_at")
    .not("paid_at", "is", null)
    .gte("created_at", since)
    .lt("updated_at", settled)
    .order("updated_at", { ascending: false })
    .limit(1000);
  if (error) throw new Error(error.message);
  const ids = (orders || []).map((o) => o.id);
  const syncById = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e2 } = await db.from("order_sheet_sync").select("order_id, synced_status, attempts, alerted_at").in("order_id", ids.slice(i, i + 200));
    if (e2) throw new Error(e2.message);
    for (const s of data || []) syncById.set(s.order_id, s);
  }
  return { orders: orders || [], syncById };
}

async function defaultSave(db, orderId, patch) {
  const { error } = await db.from("order_sheet_sync").upsert({ order_id: orderId, ...patch, updated_at: new Date().toISOString() }, { onConflict: "order_id" });
  if (error) console.warn("[sheet-resync] simpan gagal:", error.message);
}

export async function resyncSheetTick(deps = {}) {
  const db = deps.supabase || supabase;
  const now = deps.now ? deps.now() : Date.now();
  const load = deps.load || ((n) => defaultLoad(db, n));
  const save = deps.save || ((id, patch) => defaultSave(db, id, patch));
  const push = deps.push;
  const alert = deps.alert;
  const { orders, syncById } = await load(now);
  const out = { checked: orders.length, pushed: 0, failed: 0, alerted: 0 };
  for (const o of orders) {
    const sync = syncById.get(o.id) || null;
    const d = resyncDecision(o, sync);
    if (d === "ok" || d === "silent") continue;
    if (d === "alert") {
      await alert(resyncAlertText(o), o);
      await save(o.id, { synced_status: sync?.synced_status ?? null, attempts: Number(sync?.attempts) || 0, alerted_at: new Date(now).toISOString() });
      out.alerted++;
      continue;
    }
    if (out.pushed + out.failed >= RESYNC_MAX_PER_TICK) continue;
    let r;
    try { r = await push(o); } catch (e) { r = { success: false, message: e?.message || String(e) }; }
    if (r?.success) { out.pushed++; continue; } // push yang berhasil mencatat dirinya sendiri
    out.failed++;
    await save(o.id, { synced_status: sync?.synced_status ?? null, attempts: (Number(sync?.attempts) || 0) + 1, alerted_at: sync?.alerted_at ?? null });
  }
  if (out.pushed || out.failed || out.alerted) console.log(`📊 Sheet resync: cek ${out.checked}, kirim ulang ${out.pushed}, gagal ${out.failed}, peringatan ${out.alerted}`);
  return out;
}

export function startSheetResync(deps) {
  console.log(`📊 Sheet resync started — every ${RESYNC_INTERVAL_MS / 1000}s`);
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try { await resyncSheetTick(deps); } catch (e) { console.error("Sheet resync error:", e?.message || e); } finally { running = false; }
  }, RESYNC_INTERVAL_MS);
}
