// ═══════════════════════════════════════════════════════════
// Menu Keuangan (KHUSUS OWNER, hanya baca) — LPH tahap 1.
// Laba (RINGKASAN + PENGELUARAN), saldo (STOK ALL + GIFTER), riwayat top-up
// & riwayat harga supplier. Data dibaca dari Apps Script LPH (owner_report);
// sheet tetap mesin hitungnya.
//
// Owner = email akun (diambil ULANG dari Supabase Auth lewat actor.user_id,
// bukan dari label kiriman web) yang ada di OWNER_EMAILS (default
// seinaaru@gmail.com). Admin lain → 403.
// ═══════════════════════════════════════════════════════════

import { supabase as defaultDb } from "./supabase.js";

const DEFAULT_OWNERS = ["seinaaru@gmail.com"];
export function ownerEmails(env = process.env) {
  const list = String(env.OWNER_EMAILS || "")
    .split(/[,\s]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return list.length ? list : DEFAULT_OWNERS;
}

export async function isOwner(actor, { db = defaultDb, env = process.env } = {}) {
  const id = actor?.user_id;
  if (!id) return false;
  try {
    const { data, error } = await db.auth.admin.getUserById(id);
    if (error || !data?.user?.email) return false;
    return ownerEmails(env).includes(String(data.user.email).toLowerCase());
  } catch {
    return false;
  }
}

async function callScript(payload, { fetchImpl = fetch, env = process.env, timeoutMs = 40_000 } = {}) {
  const url = env.APPS_SCRIPT_URL;
  const key = env.APPS_SCRIPT_SECRET;
  if (!url || !key) return { success: false, message: "Apps Script belum dikonfigurasi" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, key }),
      redirect: "follow",
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || data.success === false) return { success: false, message: String(data.error || data.message || `HTTP ${res.status}`) };
    return { success: true, ...data };
  } catch (e) {
    return { success: false, message: e?.name === "AbortError" ? "Apps Script timeout" : String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

const CACHE_MS = 60_000;
let cache = null; // { at, data }
let inflight = null;

export function _resetOwnerReportCache() {
  cache = null;
  inflight = null;
}

// Ambil laporan (cache 60 dtk; fresh=true memaksa baca ulang).
export async function fetchOwnerReport({ fresh = false, deps = {} } = {}) {
  const now = Date.now();
  if (!fresh && cache && now - cache.at < CACHE_MS) return { ok: true, data: cache.data, cached: true };
  if (inflight) return inflight;
  inflight = (async () => {
    const r = await callScript({ action: "owner_report" }, deps);
    if (!r.success) return { ok: false, message: `Gagal baca LPH: ${r.message}` };
    const data = r.data || {};
    cache = { at: Date.now(), data };
    return { ok: true, data, cached: false };
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

// Tambah baris PENGELUARAN di LPH (KHUSUS OWNER). Validasi di sini; Apps Script menulis
// baris kosong pertama di A:C (TANGGAL, KETERANGAN, JUMLAH) lewat aksi owner_expense_add.
export function validateExpense(p) {
  const date = String(p?.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00+07:00`))) return { error: "Tanggal tidak valid" };
  const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  if (date > today) return { error: "Tanggal tidak boleh di masa depan" };
  const note = String(p?.note || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!note) return { error: "Keterangan wajib diisi" };
  if (/^[=+\-@]/.test(note)) return { error: "Keterangan tidak boleh diawali = + - @" };
  const amount = Math.round(Number(p?.amount));
  if (!Number.isFinite(amount) || amount <= 0) return { error: "Jumlah harus lebih dari 0" };
  if (amount > 100_000_000) return { error: "Jumlah terlalu besar (maks Rp100 jt)" };
  const reqId = String(p?.request_id || "").slice(0, 64);
  return { value: { date, note, amount, request_id: reqId } };
}

export async function addExpense(p, { deps = {} } = {}) {
  const v = validateExpense(p);
  if (v.error) return { ok: false, message: v.error, status: 400 };
  const r = await callScript({ action: "owner_expense_add", ...v.value }, deps);
  if (!r.success) return { ok: false, message: `Gagal menulis ke LPH: ${r.message}`, status: 502 };
  cache = null; // laporan berikutnya baca ulang
  return { ok: true, data: { row: r.row ?? null, duplicate: !!r.duplicate, ...v.value } };
}
