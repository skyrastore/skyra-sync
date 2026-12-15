// ═══════════════════════════════════════════════════════════
// Menu panel "Produk manual" (15/12/2026) — keputusan owner:
//   • APP PREMIUM (LPH): editor penuh — tambah/ubah app, paket, harga jual,
//     harga VIP, kategori, status AKTIF/HABIS, "Tampil di web". MODAL khusus owner.
//   • PRODUK LAIN (K), SKY ID (H), SKY LOGIN (J), SKY GIFT (J): hanya saklar
//     STATUS AKTIF/HABIS. Harga game lain tetap rumus di Sheet (tidak disentuh).
//
// Sheet tetap sumber kebenaran: VPS → Apps Script LPH
//   manual_product_list / manual_product_upsert / manual_product_status
// (kode: PRODUK-MANUAL.gs). Aksi bridge panel:
//   manual_product_list · manual_product_save · manual_product_status
//
// "Tampil di web" OFF juga menandai products.admin_hidden (sama dengan saklar
// Katalog): game app-* ber-stock_mode stock_qty, jadi produk yang hilang dari
// pricelist TIDAK otomatis disembunyikan sheet-sync.
// ═══════════════════════════════════════════════════════════

import { supabase as defaultDb } from "./supabase.js";
import { callScript as defaultCallScript } from "./manual-order.js";
import { isOwner as defaultIsOwner } from "./owner-report.js";

export const PRODUCT_ACTIONS = ["manual_product_list", "manual_product_save", "manual_product_status"];
export const STATUS_TABS = ["APP PREMIUM", "PRODUK LAIN", "SKY ID", "SKY LOGIN", "SKY GIFT"];
export const MAX_PRICE_IDR = 50_000_000;

const ok = (message, data) => ({ status: 200, ok: true, message, data });
const refuse = (message, status = 400) => ({ status, ok: false, message });
// Balasan Apps Script dianggap berhasil HANYA bila success === true dan bentuknya sesuai
// (mis. doPost lama tanpa rute baru membalas pricelist / {} → bukan "disimpan").
export const okList = (r) => r?.success === true && Array.isArray(r.apps);
export const okRow = (r) => r?.success === true && Number.isInteger(Number(r.row)) && Number(r.row) > 0;
const NOT_INSTALLED = "Sheet belum siap untuk menu ini (PRODUK-MANUAL.gs belum dipasang?). Tidak ada yang diubah.";

const str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// Sama dengan rumus APP PREMIUM H/I: REGEXREPLACE([^A-Za-z0-9]+ → "-"), buang "-" di ujung, LOWER.
export const slugPart = (s) => String(s ?? "").trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase();
export const appSku = (app, paket) => `${slugPart(app)}--${slugPart(paket)}`;
export const appGameSlug = (app) => `app-${slugPart(app)}`;
export const appLabel = (app, paket) => `${String(app).trim()} | ${String(paket).trim()}`;

// Teks yang ditulis ke sel: tidak boleh jadi rumus, tidak boleh memuat "|" (pemisah label).
const badText = (s) => /^[=+\-@]/.test(s) || s.includes("|");

// Angka rupiah bulat dari panel; teks/desimal/kosong → NaN.
function intOf(v) {
  if (typeof v === "number") return Number.isInteger(v) ? v : NaN;
  const t = String(v ?? "").trim();
  return /^\d+$/.test(t) ? Number(t) : NaN;
}
const isBlank = (v) => v === undefined || v === null || String(v).trim() === "";

// Validasi isian "Simpan app" → payload Apps Script. owner=false → modal ditolak.
export function validateAppProduct(p, { owner = false } = {}) {
  const app = str(p?.app, 60);
  const paket = str(p?.paket, 60);
  if (!app) return { error: "Nama app wajib diisi" };
  if (!paket) return { error: "Nama paket wajib diisi" };
  if (badText(app) || badText(paket)) return { error: "Nama app/paket tidak boleh diawali = + - @ atau memuat |" };
  if (!slugPart(app) || !slugPart(paket)) return { error: "Nama app/paket harus memuat huruf atau angka" };
  const kategori = str(p?.kategori, 40);
  if (kategori && badText(kategori)) return { error: "Kategori tidak boleh diawali = + - @ atau memuat |" };
  const status = String(p?.status || "AKTIF").toUpperCase().trim();
  if (!["AKTIF", "HABIS"].includes(status)) return { error: "Status harus AKTIF atau HABIS" };
  const harga = intOf(p?.harga);
  if (!Number.isFinite(harga) || harga <= 0) return { error: "Harga jual harus angka bulat lebih dari 0" };
  if (harga > MAX_PRICE_IDR) return { error: "Harga jual terlalu besar" };
  let hargaVip = null;
  if (!isBlank(p?.harga_vip)) {
    hargaVip = intOf(p.harga_vip);
    if (!Number.isFinite(hargaVip) || hargaVip <= 0) return { error: "Harga VIP harus angka bulat lebih dari 0 (kosongkan = sama dengan harga normal)" };
    if (hargaVip > harga) return { error: "Harga VIP tidak boleh lebih mahal dari harga normal" };
  }
  let modal;
  if (!isBlank(p?.modal)) {
    if (!owner) return { error: "Modal hanya bisa diisi owner", status: 403 };
    modal = intOf(p.modal);
    if (!Number.isFinite(modal) || modal < 0 || modal > MAX_PRICE_IDR) return { error: "Modal harus angka bulat 0 atau lebih" };
  }
  const match = str(p?.match, 130);
  const web = p?.web === true ? true : p?.web === false ? false : undefined;
  const requestId = /^[A-Za-z0-9-]{8,64}$/.test(String(p?.request_id || "")) ? String(p.request_id) : "";
  return {
    value: {
      match,
      app,
      paket,
      harga,
      harga_vip: hargaVip,
      kategori,
      status,
      ...(web !== undefined ? { web } : {}),
      ...(modal !== undefined ? { modal } : {}),
      request_id: requestId,
    },
  };
}

export function validateStatus(p) {
  const tab = String(p?.tab || "").trim();
  if (!STATUS_TABS.includes(tab)) return { error: "Tab tidak boleh diubah dari panel" };
  const label = str(p?.label, 200);
  if (!label) return { error: "Produk kosong" };
  const status = String(p?.status || "").toUpperCase().trim();
  if (!["AKTIF", "HABIS"].includes(status)) return { error: "Status harus AKTIF atau HABIS" };
  return { value: { tab, label, status } };
}

// Balasan Apps Script → data panel. Modal hanya untuk owner.
export function toPanelList(r, owner) {
  const apps = (r?.apps || [])
    .filter((a) => a && (a.app || a.paket))
    .map((a) => ({
      app: String(a.app || ""),
      paket: String(a.paket || ""),
      label: String(a.label || ""),
      harga: Number(a.harga) || 0,
      harga_vip: a.harga_vip == null ? null : Number(a.harga_vip) || null,
      kategori: String(a.kategori || ""),
      status: a.status === "HABIS" ? "HABIS" : "AKTIF",
      web: a.web !== false,
      ...(owner ? { modal: a.modal == null ? null : Number(a.modal) || 0 } : {}),
    }));
  const toggles = (r?.toggles || [])
    .filter((t) => t && t.label && STATUS_TABS.includes(t.tab))
    .map((t) => ({ tab: t.tab, label: String(t.label), status: t.status === "HABIS" ? "HABIS" : "AKTIF" }));
  return { web_ready: r?.web_ready === true, owner: !!owner, apps, toggles };
}

// Sudah pernah dipesan (DB)? Order manual pakai manual_meta.label, order web pakai slug + nama paket.
export async function labelHasOrders(db, label, gameSlug, paket) {
  const a = await db.from("orders").select("id").eq("manual_meta->>label", label).limit(1);
  if ((a.data || []).length) return true;
  const b = await db.from("orders").select("id").eq("game_slug", gameSlug).eq("product_name", paket).limit(1);
  return (b.data || []).length > 0;
}

async function setHidden(db, sku, hidden) {
  if (!sku) return 0;
  const patch = hidden ? { admin_hidden: true, is_available: false } : { admin_hidden: false };
  const { data, error } = await db.from("products").update(patch).eq("supplier", "manual").eq("supplier_sku", sku).select("id");
  if (error) {
    console.warn(`[produk-manual] admin_hidden ${sku}: ${error.message}`);
    return 0;
  }
  return (data || []).length;
}

async function audit(db, actor, action, before, after) {
  try {
    await db.from("admin_audit_log").insert({
      admin_user_id: actor?.user_id || null,
      admin_label: actor?.label || "panel",
      source: "panel",
      action,
      order_id: null,
      before: before ?? null,
      after: after ?? null,
    });
  } catch (e) {
    console.warn(`[produk-manual] audit gagal (${action}):`, e?.message || e);
  }
}

export async function handleManualProducts(action, params, actor, deps = {}) {
  const db = deps.supabase || defaultDb;
  const call = deps.callScript || defaultCallScript;
  const checkOwner = deps.isOwner || defaultIsOwner;
  const p = params && typeof params === "object" ? params : {};

  if (action === "manual_product_list") {
    const owner = await checkOwner(actor, { db });
    const r = await call({ action: "manual_product_list", with_modal: owner }, { timeoutMs: 45_000 });
    if (r.success !== true) return refuse(`Gagal baca Sheet: ${r.message || "tidak ada balasan"}`, 502);
    if (!okList(r)) return refuse(NOT_INSTALLED, 502);
    return ok("ok", toPanelList(r, owner));
  }

  if (action === "manual_product_save") {
    const owner = await checkOwner(actor, { db });
    const v = validateAppProduct(p, { owner });
    if (v.error) return refuse(v.error, v.status || 400);
    const val = v.value;
    const label = appLabel(val.app, val.paket);
    // Ganti nama label yang sudah pernah dipesan ditolak (pencarian harga pakai nama).
    if (val.match && val.match !== label) {
      const [oa, ...rest] = val.match.split("|");
      const op = rest.join("|").trim();
      if (await labelHasOrders(db, val.match, appGameSlug(oa), op)) {
        return refuse(`Nama tidak bisa diubah: "${val.match}" sudah pernah dipesan. Tambah sebagai produk baru lalu tandai yang lama HABIS.`, 409);
      }
    }
    const r = await call({ action: "manual_product_upsert", ...val }, { timeoutMs: 45_000 });
    if (r.success !== true) {
      const msg = String(r.message || "Gagal menyimpan ke Sheet");
      return refuse(msg, /tidak ditemukan|sudah ada|tidak bisa diubah|belum bisa|sibuk/i.test(msg) ? 409 : 502);
    }
    if (!okRow(r)) return refuse(`Belum tersimpan: ${NOT_INSTALLED}`, 502);
    // Sinkron saklar web ke DB (produk lama yang sudah ada di web).
    const sku = String(r.sku || appSku(val.app, val.paket));
    let hiddenChanged = 0;
    if (r.web_ready && r.web === false) hiddenChanged += await setHidden(db, sku, true);
    if (r.web_ready && r.web === true && r.prev && r.prev.web === false) hiddenChanged += await setHidden(db, sku, false);
    // Ganti nama (belum pernah dipesan) → SKU baru; produk SKU lama disembunyikan.
    if (r.prev && r.prev.sku && r.prev.sku !== sku) hiddenChanged += await setHidden(db, String(r.prev.sku), true);
    await audit(db, actor, r.created ? "manual_product_add" : "manual_product_edit", r.prev ? { label: r.prev.label, web: r.prev.web } : null, {
      label,
      harga: val.harga,
      harga_vip: val.harga_vip,
      status: val.status,
      web: r.web ?? null,
      modal_changed: val.modal !== undefined,
      row: r.row ?? null,
    });
    const what = r.duplicate ? "sudah tersimpan sebelumnya" : r.created ? "ditambahkan" : "disimpan";
    return ok(`${label} ${what}. Etalase & web ikut berubah ±5 menit.`, { row: r.row ?? null, created: !!r.created, web: r.web ?? null, web_ready: !!r.web_ready, hidden_changed: hiddenChanged });
  }

  if (action === "manual_product_status") {
    const v = validateStatus(p);
    if (v.error) return refuse(v.error);
    const r = await call({ action: "manual_product_status", ...v.value }, { timeoutMs: 45_000 });
    if (r.success !== true) {
      const msg = String(r.message || "Gagal mengubah status di Sheet");
      return refuse(msg, /tidak ditemukan/i.test(msg) ? 404 : /sibuk/i.test(msg) ? 409 : 502);
    }
    if (!okRow(r)) return refuse(`Status belum berubah: ${NOT_INSTALLED}`, 502);
    if (r.before !== r.status) await audit(db, actor, "manual_product_status", { tab: v.value.tab, label: v.value.label, status: r.before }, { status: r.status });
    return ok(`${v.value.label}: ${v.value.status}`, { before: r.before ?? null, status: r.status ?? v.value.status });
  }

  return refuse("action tidak dikenal");
}
