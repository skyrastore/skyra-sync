// ═══════════════════════════════════════════════════════════
// Order manual (WA/IG) lewat panel admin — 13/12/2026.
//
// Alur (RANCANGAN-ORDER-MANUAL.md opsi A):
//   panel → /admin/action manual_create → orders (order_source 'manual')
//         → Apps Script manual_order_upsert → INTERNAL › ORDER BY MANUAL
//
// Keputusan owner 13/12:
//   1. Order manual HANYA dicatat lewat panel (sheet tidak diketik lagi).
//   2. Order manual lama sejak 03/12/2026 diimpor read-only (origin 'sheet'),
//      dedup lewat ID ORDER (kolom N) → orders.manual_ref. Sheet tidak diubah.
//   3. Order manual TIDAK memicu notif HP / Telegram.
//
// Order manual TIDAK pernah masuk alur bayar web: disisipkan langsung
// 'paid' dengan tg_paid_notified_at + admin_push_sent_at terisi (poller &
// Web Push melewatinya), tidak pernah pending_payment (expirer & kode unik
// GoPay tidak menyentuhnya), dan pushOrderToSheet mengalihkannya ke sini
// (bukan ORDER WEB).
//
// Modal/laba TIDAK pernah disimpan atau dikirim ke panel: dihitung sheet.
// ═══════════════════════════════════════════════════════════

import { supabase as defaultDb } from "./supabase.js";

const APPS_SCRIPT_URL = () => process.env.APPS_SCRIPT_URL;
const APPS_SCRIPT_SECRET = () => process.env.APPS_SCRIPT_SECRET;

export const GIFT_SLUG = "sky-via-gift";
export const MANUAL_SLUG = "manual";
// Order lama yang diimpor: hanya yang masuk RINGKASAN (sejak 03/12/2026).
// 18/12/2026: mundur ke 01/12 — pre-order 02/12 (jadwal kirim 18/12) tadinya tidak ikut ke panel.
export const LEGACY_SINCE = "2026-12-01";

export const isManualOrder = (o) => o?.order_source === "manual";
export const isLegacyManual = (o) => isManualOrder(o) && o?.manual_meta?.origin === "sheet";
// Order lama TANPA ID ORDER (kolom N kosong → kunci LEGACY-…): tidak bisa
// dicocokkan ke baris sheet → hanya tampilan.
export const isLegacyNoRef = (o) => isLegacyManual(o) && String(o?.manual_ref || "").startsWith("LEGACY-");
// Order lama DENGAN ID ORDER: dikelola penuh di panel (keputusan owner
// "semua lewat panel"); status ditulis balik ke baris N yang sama.
export const isLegacyWithRef = (o) => isLegacyManual(o) && !isLegacyNoRef(o) && !!String(o?.manual_ref || "").trim();

// ── Metode bayar & potongan (aturan kolom BAYAR) ──
//   QRIS > Rp100rb → ×0,993 · GOPAY POT 1K → −1.000 · PAYPAL → $ × 17.000
//   QRIS DANA, BCA, GOPAY NON POT → tanpa potongan
export const PAY_METHODS = ["QRIS", "QRIS DANA", "BCA", "GOPAY POT 1K", "GOPAY NON POT", "PAYPAL"];
export const PAYPAL_RATE_IDR = 17000;
// Batas atas nominal dibayar (salah ketik nol / tempel angka lain → ditolak).
export const MAX_NOMINAL_IDR = 50_000_000;
export const MAX_NOMINAL_USD = 5_000;

export function receivedIdr(method, amount) {
  const m = String(method || "").toUpperCase().trim();
  const n = Number(amount);
  if (!PAY_METHODS.includes(m)) throw new Error("Metode bayar tidak dikenal");
  if (!Number.isFinite(n) || n <= 0) throw new Error("Nominal harus lebih dari 0");
  if (m === "PAYPAL" && n > MAX_NOMINAL_USD) throw new Error(`Nominal PayPal maksimal $${MAX_NOMINAL_USD.toLocaleString("en-US")}`);
  if (m !== "PAYPAL" && n > MAX_NOMINAL_IDR) throw new Error(`Nominal maksimal Rp${MAX_NOMINAL_IDR.toLocaleString("id-ID")}`);
  if (m === "PAYPAL") return Math.round(n * PAYPAL_RATE_IDR);
  if (m === "QRIS") return n > 100000 ? Math.round(n * 0.993) : Math.round(n);
  if (m === "GOPAY POT 1K") return Math.max(0, Math.round(n) - 1000);
  return Math.round(n);
}

// Status DB → teks kolom D ORDER BY MANUAL.
export function sheetStatus(o) {
  if (o?.refunded_at) return "CANCEL / REFUND";
  if (o?.status === "done") return "DONE";
  if (["failed", "cancelled", "refunded", "expired"].includes(o?.status)) return "CANCEL / REFUND";
  return "PENDING";
}
// Teks kolom D → status DB (impor order lama).
export function dbStatusFromSheet(s) {
  const t = String(s || "").toUpperCase().trim();
  if (t === "DONE") return "done";
  if (t.startsWith("CANCEL") || t.includes("REFUND")) return "cancelled";
  return "paid";
}

// "SKY GIFT | Cozy Hermit Boots" → { game: "SKY GIFT", item: "Cozy Hermit Boots" }
export function splitLabel(label) {
  const s = String(label || "").trim();
  const i = s.indexOf("|");
  if (i < 0) return { game: "Lainnya", item: s };
  return { game: s.slice(0, i).trim() || "Lainnya", item: s.slice(i + 1).trim() || s };
}
export const isGiftLabel = (label) => /^SKY GIFT\b/i.test(String(label || "").trim());

function wibParts(d = new Date()) {
  const w = new Date(d.getTime() + 7 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return { yy: p(w.getUTCFullYear() % 100), mm: p(w.getUTCMonth() + 1), dd: p(w.getUTCDate()), h: p(w.getUTCHours()), m: p(w.getUTCMinutes()), s: p(w.getUTCSeconds()) };
}
export function newManualCode(d = new Date(), rand = Math.random) {
  const t = wibParts(d);
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let r = "";
  for (let i = 0; i < 4; i++) r += abc[Math.floor(rand() * abc.length)];
  return `MN-${t.yy}${t.mm}${t.dd}-${t.h}${t.m}${t.s}-${r}`;
}

// Kunci deterministik untuk baris lama tanpa ID ORDER (N kosong). Tidak
// pernah ditulis balik ke sheet.
export function legacyKey(row, seq = 1) {
  const base = [String(row.tanggal || "").slice(0, 10), String(row.nama || "").trim().toUpperCase(), String(row.produk || "").trim().toUpperCase()].join("|");
  let h = 2166136261;
  for (const ch of base) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return `LEGACY-${String(row.tanggal || "").slice(0, 10).replace(/-/g, "")}-${h.toString(36).toUpperCase()}-${seq}`;
}
// Prefix "MS-" (Manual Sheet) untuk order lama. Yang tanpa ID ORDER menjadi
// "MS-LEGACY-…" (hanya tampilan) — panel mengeluarkan HANYA itu dari
// "Butuh proses" / "Macet"; yang ber-ID ORDER ikut dihitung (bisa diproses).
export const LEGACY_CODE_PREFIX = "MS-";
const codeFromRef = (ref) => `${LEGACY_CODE_PREFIX}${String(ref).replace(/[^A-Za-z0-9-]/g, "")}`.slice(0, 40);

// ── Apps Script ──
export async function callScript(payload, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const url = APPS_SCRIPT_URL();
  const key = APPS_SCRIPT_SECRET();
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

// Katalog etalase ORDER BY MANUAL R:W + daftar gifter. Hanya label, harga
// jual NV/VIP, status, dan "butuh gifter" (AKUN = NINTENDO). Jenis akun
// sumber lain (ITUNES/XBOX) & nama akun tidak dikirim ke panel.
export async function fetchManualSheet(opts = {}) {
  const r = await callScript({ action: "manual_order_list", since: opts.since || LEGACY_SINCE, with_rows: !!opts.withRows }, opts);
  if (!r.success) return r;
  const catalog = (r.catalog || [])
    .filter((c) => c && c.produk && String(c.status || "").toUpperCase() !== "HABIS")
    .map((c) => ({
      label: String(c.produk),
      harga: Number(c.harga) || 0,
      harga_vip: Number(c.vip) || 0,
      need_gifter: String(c.akun || "").toUpperCase() === "NINTENDO",
    }));
  const gifters = (r.gifters || []).filter((g) => g && g.kode).map((g) => ({ name: String(g.kode), sisa_usd: Number(g.sisa) || 0 }));
  return { success: true, catalog, gifters, rows: r.rows || [] };
}

// Baris DB → payload manual_order_upsert (kolom yang boleh ditulis saja).
export function toSheetPayload(o) {
  const mm = o.manual_meta || {};
  const cd = o.custom_data || {};
  const friend = cd.friend_preselected ? "SUDAH BERTEMAN" : o.friend_added_at || "";
  return {
    id_order: o.manual_ref || o.order_code,
    tanggal: o.paid_at || o.created_at,
    nama: String(cd.buyer_name || "").toUpperCase(),
    produk: mm.label || `${o.game_name} | ${o.product_name}`,
    status: sheetStatus(o),
    gifter: cd.gifter_code || "",
    vip: mm.vip ? "VIP" : "NON VIP",
    diterima: Number(mm.received_idr) || 0,
    invoice: mm.invoice || "",
    catatan: mm.note || "",
    friend,
    qty: Number(o.qty) || 1,
    harga_kunci: Number(o.product_price_idr) || 0,
  };
}

// Order lama dengan ID ORDER: hanya kolom status yang ditulis balik
// (D STATUS, F GIFTER, O FRIEND) ke baris N yang sama — tidak pernah
// membuat baris baru, kolom lain (nama/produk/diterima/harga) tetap milik sheet.
export function toSheetStatusPayload(o) {
  const cd = o.custom_data || {};
  return {
    id_order: o.manual_ref,
    only_status: true,
    status: sheetStatus(o),
    gifter: cd.gifter_code || "",
    friend: cd.friend_preselected ? "SUDAH BERTEMAN" : o.friend_added_at || "",
  };
}

// Dipanggil dari pushOrderToSheet untuk order_source 'manual'. Order lama
// tanpa ID ORDER (LEGACY-…) TIDAK pernah ditulis balik.
export async function pushManualOrderToSheet(order, opts = {}) {
  if (!isManualOrder(order)) return { success: false, message: "bukan order manual" };
  if (isLegacyNoRef(order)) return { success: true, skipped: "legacy" };
  const payload = isLegacyWithRef(order) ? toSheetStatusPayload(order) : toSheetPayload(order);
  const r = await callScript({ action: "manual_order_upsert", order: payload }, opts);
  if (r.success) console.log(`📒 ORDER BY MANUAL ${order.order_code}: ${r.action || "ok"} row ${r.row ?? "?"}`);
  else console.warn(`📒 ORDER BY MANUAL ${order.order_code} gagal: ${r.message}`);
  // Kolom N sheet berisi rumus yang membuat ID ORDER sendiri (GF-/LI-/xx-…).
  // Apps Script mengembalikan ID itu (id_ref) → jadi kunci pencocokan berikutnya.
  if (r.success && r.id_ref && !isLegacyManual(order) && String(r.id_ref) !== String(order.manual_ref || "")) {
    const db = opts.supabase || defaultDb;
    try {
      const { error } = await db.from("orders").update({ manual_ref: String(r.id_ref) }).eq("id", order.id);
      if (error) console.warn(`📒 ${order.order_code}: gagal simpan ID ORDER ${r.id_ref}: ${error.message}`);
      else order.manual_ref = String(r.id_ref);
    } catch (e) {
      console.warn(`📒 ${order.order_code}: gagal simpan ID ORDER: ${e?.message || e}`);
    }
  }
  return r;
}

const REQ_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isReqId = (v) => REQ_ID_RE.test(String(v || ""));

// Order panel yang sudah dibuat dengan client_req_id yang sama (klik ulang / ulang setelah timeout).
async function findByReqId(db, reqId) {
  const { data } = await db
    .from("orders")
    .select("id, order_code, status, total_idr, manual_meta")
    .eq("order_source", "manual")
    .eq("manual_meta->>client_req_id", String(reqId).toLowerCase())
    .maybeSingle();
  return data || null;
}
function duplicateReply(o) {
  return {
    status: 200,
    ok: true,
    message: `Order manual ${o.order_code} sudah tersimpan sebelumnya — tidak dibuat dua kali`,
    order: { id: o.id, order_code: o.order_code, status: o.status },
    data: { received_idr: Number(o.manual_meta?.received_idr) || 0, total_idr: Number(o.total_idr) || 0, duplicate: true },
  };
}

async function multiDuplicateReply(db, groupId, n) {
  const found = [];
  for (let i = 0; i < n; i++) {
    const o = await findByReqId(db, itemReqId(groupId, i));
    if (o) found.push(o);
  }
  if (found.length !== n) {
    return {
      status: 409,
      ok: false,
      message: found.length
        ? `Isian berbeda dari order yang sudah tersimpan (${found.map((o) => o.order_code).join(", ")}). Cek daftar order, lalu buka form baru.`
        : "Gagal menyimpan: kode order bentrok. Coba simpan lagi.",
      data: { found: found.length },
    };
  }
  return {
    status: 200,
    ok: true,
    message: `Order manual ini sudah tersimpan sebelumnya (${found.map((o) => o.order_code).join(", ")}) — tidak dibuat dua kali`,
    orders: found.map((o) => ({ id: o.id, order_code: o.order_code, status: o.status })),
    data: { duplicate: true, found: found.length, orders: found.map((o) => o.order_code), received_idr: found.reduce((a, o) => a + (Number(o.manual_meta?.received_idr) || 0), 0), total_idr: found.reduce((a, o) => a + (Number(o.total_idr) || 0), 0) },
  };
}

// ── Validasi form panel → baris orders ──
export function buildManualOrder(p, catalog, now = new Date(), rand = Math.random) {
  const label = String(p?.label || "").trim();
  const item = catalog.find((c) => c.label === label);
  if (!item) throw new Error("Produk tidak ada di etalase (atau HABIS)");
  const nama = String(p?.nama || "").trim().slice(0, 80);
  if (!nama) throw new Error("Nama pembeli wajib diisi");
  const qty = Math.floor(Number(p?.qty) || 1);
  if (qty < 1 || qty > 100) throw new Error("Qty 1–100");
  const vip = !!p?.vip;
  const unit = vip && item.harga_vip > 0 ? item.harga_vip : item.harga;
  if (!(unit > 0)) throw new Error("Harga produk kosong di etalase");
  const method = String(p?.metode || "").toUpperCase().trim();
  const received = receivedIdr(method, p?.nominal);
  const gift = isGiftLabel(label);
  const gifter = String(p?.gifter || "").trim();
  if (item.need_gifter && !gifter) throw new Error("Pilih gifter");
  if (!item.need_gifter && gifter) throw new Error("Gifter hanya untuk Sky Gift");
  const friendMode = String(p?.friend || "");
  if (gift && !["sudah", "belum", "tanggal"].includes(friendMode)) throw new Error("Isi status berteman");
  const { game, item: itemName } = splitLabel(label);
  const code = newManualCode(now, rand);
  const nowIso = now.toISOString();

  const custom = { buyer_name: nama };
  if (gift) {
    const fc = String(p?.friend_code || "").trim().slice(0, 40);
    if (fc) custom.friend_code = fc;
    custom.gifter_code = gifter || null;
    if (friendMode === "sudah") custom.friend_preselected = true;
  }
  let friendAt = null;
  let sendAt = null;
  if (gift && friendMode !== "sudah") {
    const t = friendMode === "tanggal" ? new Date(String(p?.friend_at || "")) : now;
    if (Number.isNaN(t.getTime())) throw new Error("Tanggal berteman tidak valid");
    if (t.getTime() > now.getTime() + 60_000) throw new Error("Tanggal berteman tidak boleh di masa depan");
    friendAt = t.toISOString();
    sendAt = new Date(t.getTime() + 72 * 3600 * 1000).toISOString();
  }
  if (gift && p?.jadwal) {
    const j = new Date(String(p.jadwal));
    if (Number.isNaN(j.getTime())) throw new Error("Jadwal kirim tidak valid");
    sendAt = j.toISOString();
  }
  const total = unit * qty;
  return {
    order_code: code,
    order_source: "manual",
    manual_ref: code,
    supplier: "manual",
    game_slug: gift ? GIFT_SLUG : MANUAL_SLUG,
    game_name: gift ? "Sky Gift" : game,
    product_name: itemName,
    product_price_idr: unit,
    qty,
    subtotal_idr: total,
    total_idr: total,
    voucher_discount_idr: 0,
    admin_fee_idr: 0,
    payment_method: "manual",
    payment_channel: method,
    status: "paid",
    paid_at: nowIso,
    // Sudah "dikabari": poller tidak mengirim notif PAID / tidak memproses,
    // Web Push tidak pernah terkirim (keputusan owner 13/12).
    tg_paid_notified_at: nowIso,
    admin_push_sent_at: nowIso,
    custom_data: custom,
    friend_added_at: friendAt,
    scheduled_send_at: sendAt,
    notes: null,
    manual_meta: {
      origin: "panel",
      label,
      vip,
      pay_method: method,
      paid_amount: Number(p?.nominal),
      received_idr: received,
      ...(isReqId(p?.client_req_id) ? { client_req_id: String(p.client_req_id).toLowerCase() } : {}),
      invoice: String(p?.invoice || "").trim().slice(0, 200) || null,
      note: String(p?.catatan || "").trim().slice(0, 300) || null,
    },
  };
}

// ── Multi-item: satu pembayaran, beberapa item → satu order per item ──
export const MAX_MULTI_ITEMS = 20;

// Bagi angka total ke beberapa bagian sesuai bobot (harga × qty); sisa pembulatan
// masuk ke item terakhir supaya jumlahnya tepat sama dengan total.
export function splitByWeight(total, weights, decimals = 0) {
  // Largest remainder: tiap bagian dibulatkan ke bawah, sisa satuan dibagikan ke
  // pecahan terbesar → jumlah tepat sama dengan total dan tidak ada bagian minus.
  const f = 10 ** decimals;
  const t = Math.round(Number(total) * f);
  const w = weights.map((x) => Math.max(0, Number(x) || 0));
  const sum = w.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) throw new Error("Harga item kosong");
  const raw = w.map((x) => (t * x) / sum);
  const out = raw.map((x) => Math.floor(x));
  let left = t - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k][1]] += 1;
  return out.map((x) => x / f);
}

// Kunci idempoten per item dari kunci grup: dua digit hex terakhir = urutan item.
export function itemReqId(groupId, idx) {
  const g = String(groupId).toLowerCase();
  return `${g.slice(0, 34)}${idx.toString(16).padStart(2, "0")}`;
}

// Validasi SEMUA item dulu (satu salah → tidak ada yang disimpan), lalu hitung
// diterima SEKALI dari total bayar (fee QRIS >100rb / GOPAY POT 1K tidak dobel)
// dan bagi ke tiap item sesuai harga × qty.
export function buildManualOrders(p, catalog, now = new Date(), rand = Math.random) {
  const list = Array.isArray(p?.items) ? p.items : [];
  if (list.length < 1) throw new Error("Tambahkan minimal 1 item");
  if (list.length > MAX_MULTI_ITEMS) throw new Error(`Maksimal ${MAX_MULTI_ITEMS} item per order`);
  const method = String(p?.metode || "").toUpperCase().trim();
  const receivedTotal = receivedIdr(method, p?.nominal);
  const groupId = isReqId(p?.client_req_id) ? String(p.client_req_id).toLowerCase() : null;
  const rows = list.map((it, i) => {
    try {
      return buildManualOrder(
        {
          label: it?.label, qty: it?.qty, gifter: it?.gifter, friend_code: it?.friend_code ?? p?.friend_code,
          friend: it?.friend, friend_at: it?.friend_at, jadwal: it?.jadwal,
          nama: p?.nama, vip: p?.vip, metode: method, nominal: p?.nominal, invoice: p?.invoice, catatan: p?.catatan,
          client_req_id: groupId ? itemReqId(groupId, i) : undefined,
        },
        catalog, now, rand,
      );
    } catch (e) {
      throw new Error(list.length > 1 ? `Item ${i + 1}: ${e.message}` : e.message);
    }
  });
  const weights = rows.map((r) => r.total_idr);
  const recv = splitByWeight(receivedTotal, weights, 0);
  const paid = splitByWeight(Number(p?.nominal), weights, method === "PAYPAL" ? 2 : 0);
  rows.forEach((r, i) => {
    r.manual_meta.received_idr = recv[i];
    r.manual_meta.paid_amount = paid[i];
    if (rows.length > 1) {
      r.manual_meta.group = { id: groupId, index: i + 1, size: rows.length, paid_total: Number(p?.nominal), received_total: receivedTotal };
    }
  });
  return { rows, receivedTotal };
}

// ── Aksi bridge (POST /admin/action { action: "manual_*", params, actor }) ──
export async function handleManual(action, params, actor, deps = {}) {
  const db = deps.supabase || defaultDb;
  const fetchSheet = deps.fetchManualSheet || fetchManualSheet;
  const push = deps.push || pushManualOrderToSheet;

  if (action === "manual_catalog") {
    const r = await fetchSheet();
    if (!r.success) return { status: 502, ok: false, message: `Gagal ambil etalase: ${r.message}` };
    return { status: 200, ok: true, message: "ok", data: { catalog: r.catalog, gifters: r.gifters, methods: PAY_METHODS } };
  }

  if (action === "manual_create") {
    // Idempoten: client_req_id dari form. Bila sudah tercatat → kembalikan order yang ada
    // (tanpa insert & tanpa tulis sheet lagi).
    const reqId = params?.client_req_id;
    if (reqId != null && reqId !== "" && !isReqId(reqId)) return { status: 400, ok: false, message: "client_req_id tidak valid" };
    if (reqId) {
      const prev = await findByReqId(db, reqId);
      if (prev) return duplicateReply(prev);
    }
    const r = await fetchSheet();
    if (!r.success) return { status: 502, ok: false, message: `Gagal ambil etalase: ${r.message}` };
    let row;
    try {
      row = buildManualOrder(params || {}, r.catalog, deps.now ? deps.now() : new Date());
    } catch (e) {
      return { status: 400, ok: false, message: e.message };
    }
    if (row.custom_data.gifter_code && !r.gifters.some((g) => g.name === row.custom_data.gifter_code)) {
      return { status: 400, ok: false, message: "Gifter tidak ditemukan di sheet" };
    }
    const { data: order, error } = await db.from("orders").insert(row).select().single();
    if (error && reqId && (error.code === "23505" || /duplicate key|unique/i.test(String(error.message)))) {
      // Balapan dua permintaan dengan id sama: yang kalah mengembalikan order pemenang.
      const prev = await findByReqId(db, reqId);
      if (prev) return duplicateReply(prev);
    }
    if (error || !order) return { status: 500, ok: false, message: `Gagal menyimpan: ${error?.message || "?"}` };
    await db.from("admin_audit_log").insert({
      admin_user_id: actor?.user_id || null,
      admin_label: actor?.label || "panel",
      source: "panel",
      action: "manual_create",
      order_id: order.id,
      before: null,
      after: { status: order.status, label: row.manual_meta.label, total_idr: row.total_idr, received_idr: row.manual_meta.received_idr },
    }).then(() => {}, () => {});
    // Tulis ke sheet di latar; kalau gagal, tombol "Kirim ulang ke Sheet" / aksi berikutnya mengulang (idempoten per ID ORDER).
    const sheet = deps.awaitSheet ? await push(order) : (push(order).catch(() => {}), null);
    return {
      status: 200,
      ok: true,
      message: `Order manual ${order.order_code} tersimpan`,
      order: { id: order.id, order_code: order.order_code, status: order.status },
      data: { received_idr: row.manual_meta.received_idr, total_idr: row.total_idr, sheet },
    };
  }

  if (action === "manual_create_multi") {
    const groupId = params?.client_req_id;
    if (!isReqId(groupId)) return { status: 400, ok: false, message: "client_req_id wajib untuk multi-item" };
    const n = Array.isArray(params?.items) ? params.items.length : 0;
    // Idempoten: cek SEMUA kunci item. Lengkap → grup sudah dibuat (insert sekaligus);
    // sebagian → isian berbeda dengan kunci sama → tolak (jangan simpan setengah).
    if (n > 0) {
      const dup = await multiDuplicateReply(db, groupId, n);
      if (dup.data.found > 0) return dup;
    }
    const r = await fetchSheet();
    if (!r.success) return { status: 502, ok: false, message: `Gagal ambil etalase: ${r.message}` };
    let built;
    try {
      built = buildManualOrders(params || {}, r.catalog, deps.now ? deps.now() : new Date());
    } catch (e) {
      return { status: 400, ok: false, message: e.message };
    }
    for (const row of built.rows) {
      if (row.custom_data.gifter_code && !r.gifters.some((g) => g.name === row.custom_data.gifter_code)) {
        return { status: 400, ok: false, message: `Gifter ${row.custom_data.gifter_code} tidak ditemukan di sheet` };
      }
    }
    // Satu INSERT untuk semua item = atomik: semua tersimpan atau tidak sama sekali.
    const { data: orders, error } = await db.from("orders").insert(built.rows).select();
    if (error && (error.code === "23505" || /duplicate key|unique/i.test(String(error.message)))) {
      return multiDuplicateReply(db, groupId, n);
    }
    if (error || !orders?.length) return { status: 500, ok: false, message: `Gagal menyimpan: ${error?.message || "?"}` };
    for (const o of orders) {
      await db.from("admin_audit_log").insert({
        admin_user_id: actor?.user_id || null,
        admin_label: actor?.label || "panel",
        source: "panel",
        action: "manual_create",
        order_id: o.id,
        before: null,
        after: { status: o.status, label: o.manual_meta?.label, total_idr: o.total_idr, received_idr: o.manual_meta?.received_idr, group: o.manual_meta?.group || null },
      }).then(() => {}, () => {});
    }
    // Tulis ke sheet berurutan (Apps Script memakai lock); di latar kecuali tes.
    const pushAll = async () => { const out = []; for (const o of orders) out.push(await push(o).catch((e) => ({ success: false, message: String(e?.message || e) }))); return out; };
    const sheet = deps.awaitSheet ? await pushAll() : (pushAll().catch(() => {}), null);
    const codes = orders.map((o) => o.order_code);
    return {
      status: 200,
      ok: true,
      message: `${orders.length} order manual tersimpan: ${codes.join(", ")}`,
      orders: orders.map((o) => ({ id: o.id, order_code: o.order_code, status: o.status })),
      data: { received_idr: built.receivedTotal, total_idr: orders.reduce((a, o) => a + (Number(o.total_idr) || 0), 0), orders: codes, sheet },
    };
  }

  if (action === "manual_resync") {
    const id = String(params?.id || "");
    const { data: order } = await db.from("orders").select("*").eq("id", id).maybeSingle();
    if (!order || !isManualOrder(order)) return { status: 404, ok: false, message: "Order manual tidak ditemukan" };
    if (isLegacyNoRef(order)) return { status: 409, ok: false, message: "Order lama tanpa ID ORDER — hanya tampilan" };
    const r = await push(order);
    return r.success ? { status: 200, ok: true, message: "Terkirim ke Sheet" } : { status: 502, ok: false, message: `Sheet gagal: ${r.message}` };
  }

  if (action === "manual_import") {
    const r = await importLegacyManual({ ...deps, supabase: db });
    return r.ok ? { status: 200, ok: true, message: r.message, data: r } : { status: 502, ok: false, message: r.message };
  }

  return { status: 400, ok: false, message: "action tidak dikenal" };
}

// ── Impor order manual lama (read-only) ──
// Baris ORDER BY MANUAL sejak LEGACY_SINCE → orders origin 'sheet'.
// Baris yang N-nya = order panel (manual_ref milik origin 'panel') dilewati
// → tidak ada duplikat. Baris lama yang berubah di sheet ikut diperbarui.
const wibDay = (iso) => new Date(Date.parse(iso) + 7 * 3600 * 1000).toISOString().slice(0, 10);
// "GF-261202-120705-126" → 2026-12-02 12:07:05 WIB. Bukan pola itu → null.
export function refTimeIso(ref) {
  const m = /^[A-Z]{2,3}-(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-|$)/.exec(String(ref || ""));
  if (!m) return null;
  const d = new Date(`20${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+07:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function legacyRowToOrder(row, ref) {
  const { game, item } = splitLabel(row.produk);
  const gift = isGiftLabel(row.produk);
  const unit = Number(row.harga_kunci) || Number(row.harga) || 0;
  const qty = Math.min(100, Math.max(1, Math.floor(Number(row.qty) || 1)));
  const status = dbStatusFromSheet(row.status);
  const at = row.tgl_input || row.tanggal;
  const dateIso = at ? new Date(at).toISOString() : new Date().toISOString();
  // Kolom TANGGAL hanya berisi tanggal (jam 00:00). Jam sebenarnya ada di ID ORDER,
  // supaya urutan order manual vs web di panel sesuai siapa yang order duluan.
  const refIso = refTimeIso(ref);
  const atIso = refIso && wibDay(refIso) === wibDay(dateIso) ? refIso : dateIso;
  const custom = { buyer_name: String(row.nama || "").trim() || "—" };
  if (gift && row.gifter) custom.gifter_code = String(row.gifter);
  const friendSudah = /SUDAH|LAMA/i.test(String(row.friend || ""));
  if (gift && friendSudah) custom.friend_preselected = true;
  const friendAt = gift && !friendSudah && row.friend && !Number.isNaN(Date.parse(row.friend)) ? new Date(row.friend).toISOString() : null;
  const sendAt = gift && row.jadwal && !Number.isNaN(Date.parse(row.jadwal)) ? new Date(row.jadwal).toISOString() : null;
  return {
    order_code: codeFromRef(ref),
    order_source: "manual",
    manual_ref: ref,
    supplier: "manual",
    game_slug: gift ? GIFT_SLUG : MANUAL_SLUG,
    game_name: gift ? "Sky Gift" : game,
    product_name: item,
    product_price_idr: unit,
    qty,
    subtotal_idr: unit * qty,
    total_idr: unit * qty,
    voucher_discount_idr: 0,
    admin_fee_idr: 0,
    payment_method: "manual",
    payment_channel: null,
    status,
    created_at: atIso,
    paid_at: atIso,
    fulfilled_at: status === "done" ? atIso : null,
    tg_paid_notified_at: atIso,
    admin_push_sent_at: atIso,
    custom_data: custom,
    friend_added_at: friendAt,
    scheduled_send_at: sendAt,
    manual_meta: {
      origin: "sheet",
      label: String(row.produk || ""),
      vip: String(row.vip || "").toUpperCase() === "VIP",
      received_idr: Number(row.diterima) || 0,
      invoice: row.invoice ? String(row.invoice).slice(0, 200) : null,
      note: row.catatan ? String(row.catatan).slice(0, 300) : null,
      sheet_status: String(row.status || ""),
      sheet_row: Number(row.row) || null,
    },
  };
}

export async function importLegacyManual(deps = {}) {
  const db = deps.supabase || defaultDb;
  const fetchSheet = deps.fetchManualSheet || fetchManualSheet;
  const r = await fetchSheet({ withRows: true, since: LEGACY_SINCE });
  if (!r.success) return { ok: false, message: `Gagal baca ORDER BY MANUAL: ${r.message}` };
  const since = Date.parse(`${LEGACY_SINCE}T00:00:00+07:00`);
  const seen = new Map();
  let inserted = 0, updated = 0, skippedPanel = 0, skippedOld = 0, unchanged = 0, adopted = 0;
  for (const row of r.rows) {
    if (!row || !row.nama || !row.produk) continue;
    const t = Date.parse(row.tanggal || row.tgl_input || "");
    if (!Number.isFinite(t) || t < since) { skippedOld++; continue; }
    let ref = String(row.id_order || "").trim();
    // Baris yang ditulis panel (Apps Script menyimpan ID panel ↔ ID sheet):
    // jangan diimpor ulang; pastikan order panel memakai ID sheet sebagai manual_ref.
    if (row.panel_id) {
      const { data: own } = await db.from("orders").select("id, manual_ref").eq("order_code", String(row.panel_id)).maybeSingle();
      if (own) {
        if (ref && own.manual_ref !== ref) await db.from("orders").update({ manual_ref: ref }).eq("id", own.id);
        skippedPanel++;
        continue;
      }
    }
    if (!ref) {
      const k = legacyKey(row, 1);
      const n = (seen.get(k) || 0) + 1;
      seen.set(k, n);
      ref = legacyKey(row, n);
    }
    const { data: cur, error: lookErr } = await db.from("orders").select("id, order_source, manual_meta, status, total_idr, custom_data").eq("manual_ref", ref).maybeSingle();
    // Kolom manual_ref belum ada (migrasi belum dijalankan) → berhenti, jangan spam.
    if (lookErr) return { ok: false, message: `Impor berhenti: ${lookErr.message}` };
    if (cur && cur.manual_meta?.origin !== "sheet") { skippedPanel++; continue; }
    // Sudah dikelola dari panel (aksi pertama menandai adopted_at): panel =
    // sumber kebenaran, impor tidak menimpanya lagi.
    if (cur && cur.manual_meta?.adopted_at) { adopted++; continue; }
    const next = legacyRowToOrder(row, ref);
    if (!cur) {
      const { error } = await db.from("orders").insert(next);
      if (error) { console.warn(`[manual-import] ${ref}: ${error.message}`); continue; }
      inserted++;
      continue;
    }
    const same = cur.status === next.status && Number(cur.total_idr) === next.total_idr &&
      JSON.stringify(cur.manual_meta) === JSON.stringify(next.manual_meta) &&
      JSON.stringify(cur.custom_data) === JSON.stringify(next.custom_data);
    if (same) { unchanged++; continue; }
    const { order_code: _c, created_at: _a, ...patch } = next;
    await db.from("orders").update(patch).eq("id", cur.id).eq("order_source", "manual");
    updated++;
  }
  const message = `Impor order manual lama: ${inserted} baru, ${updated} diperbarui, ${unchanged} sama, ${skippedPanel} order panel dilewati, ${adopted} dikelola panel`;
  console.log(`📒 ${message}`);
  return { ok: true, message, inserted, updated, unchanged, skippedPanel, skippedOld, adopted };
}

const IMPORT_INTERVAL_MS = Number(process.env.MANUAL_IMPORT_INTERVAL_MS || 30 * 60 * 1000);
export function startManualImportPoller() {
  if (String(process.env.MANUAL_IMPORT_ENABLED || "true").toLowerCase() === "false") return;
  const run = () => importLegacyManual().catch((e) => console.warn("[manual-import]", e?.message || e));
  setTimeout(run, 60_000);
  setInterval(run, IMPORT_INTERVAL_MS);
}
