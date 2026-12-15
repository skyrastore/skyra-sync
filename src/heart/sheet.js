// ═══════════════════════════════════════════════════════════
// Heart Tahap D — pembukuan order Heart WEB → LPH tab "HEART WEB".
//
// Kolom A–J identik dengan tab HEART lama (IMPORTRANGE MASTER_ORDERS), supaya
// RINGKASAN cukup menjumlah HEART!J + 'HEART WEB'!J per tanggal:
//   A TANGGAL (tanggal bayar WIB) · B KODE ORDER · C NAMA · D PRODUK · E QTY
//   (heart; Event = jumlah hari, sama seperti lama) · F BAYAR · G HARGA ·
//   H DITERIMA · I MODAL · J LABA · K STATUS · L WORKER · M DIPERBARUI
// Aturan (sama dengan tab HEART lama / ADDENDUM #7):
//   DITERIMA (src/money.js receivedIdr, sama dengan ORDER WEB):
//             QRIS GoPay ≤ Rp100.000 → harga; > Rp100.000 → harga − ceil(0,7%);
//             iPaymu QRIS → harga − ceil(0,5% / 0,7% > Rp100.000); iPaymu VA/retail →
//             harga − admin fee; PayPal → USD sebelum fee PayPal × 17.000
//             (payment_meta.usd_base ?? usd_total — USD pricelist tanpa fee, ikut voucher; BUKAN price_usd paket); Wise / Saldo → harga.
//   MODAL = qty heart × upah snapshot / 100 (snapshot Rp/100 heart saat assign).
//   LABA = DITERIMA − MODAL. Batal / refund → DITERIMA, MODAL, LABA = 0.
//   Belum ada worker → MODAL & LABA kosong (terisi saat di-assign).
// Order hasil migrasi (legacy_record_id terisi) TIDAK ditulis — sudah ada di tab
// HEART lama (hindari laba dobel).
// Sinkron = upsert per KODE ORDER (kolom B) lewat Apps Script action
// "upsert_heart_orders". Idempoten; tidak pernah menggeser/menghapus baris.
// ═══════════════════════════════════════════════════════════

import { WIB_OFFSET_MS } from "./logic.js";
import { receivedIdr, isIpaymuQris, PAYPAL_RATE_IDR } from "../money.js";
import { callWithLockRetry } from "../apps-script-lock-retry.js";

export { PAYPAL_RATE_IDR };
const COUNTED = ["paid", "fulfilling", "done"];

const LABEL = { instant: "Heart Instant", special: "Heart Special", reguler: "Heart Reguler", event: "Heart Event" };
const BAYAR = { qris_gopay: "QRIS", paypal: "PayPal", wise: "Wise", wallet: "Saldo" };
const bayarLabel = (order, method) => (method === "ipaymu" ? (isIpaymuQris(order) ? "QRIS" : "iPaymu") : BAYAR[method] || method || "");
const STATUS = { paid: "dibayar", fulfilling: "diproses", done: "selesai", cancelled: "batal", expired: "kedaluwarsa", failed: "gagal", refunded: "refund", pending_payment: "belum bayar" };

function wibDate(iso) {
  const d = new Date(new Date(iso).getTime() + WIB_OFFSET_MS);
  return d.toISOString().slice(0, 10); // yyyy-mm-dd (Apps Script mengubah ke tanggal sheet)
}

/** Satu baris HEART WEB dari orders + heart_orders (+ nama worker). null = tidak dibukukan. */
export function heartSheetRow(order, h, workerName = null) {
  if (!order || !h || h.legacy_record_id || !order.paid_at) return null;
  const total = Math.round(Number(order.total_idr) || 0);
  const method = String(order.payment_method || "").toLowerCase();
  const refunded = !!order.refunded_at || order.status === "refunded";
  const counted = COUNTED.includes(order.status) && !refunded;
  const diterima = receivedIdr(order, {}, { usdPriced: true }); // USD pricelist, tanpa fee PayPal
  const snap = h.worker_rate_snap == null ? null : Number(h.worker_rate_snap);
  const modal = snap == null || !Number.isFinite(snap) ? null : Math.round(((Number(h.qty) || 0) * snap) / 100);
  return {
    tanggal: wibDate(order.paid_at),
    kode: order.order_code,
    nama: h.customer_name || order.custom_data?.buyer_name || "",
    produk: LABEL[h.product_type] || order.product_name || "",
    qty: h.product_type === "event" ? Number(h.event_days) || 0 : Number(h.qty) || 0,
    bayar: bayarLabel(order, method),
    harga: total,
    diterima: counted ? diterima : 0,
    modal: counted ? modal : 0,
    laba: counted ? (modal == null ? null : diterima - modal) : 0,
    status: refunded ? "refund" : STATUS[order.status] || order.status,
    worker: workerName || "",
    diperbarui: new Date().toISOString(),
  };
}

function gatewayIsProduction(env = process.env) {
  const doku = (env.DOKU_ENV || "sandbox").toLowerCase() === "production";
  const ipaymu = (env.IPAYMU_ENV || "sandbox").toLowerCase() === "production";
  return doku || ipaymu;
}

/**
 * Kirim ulang semua order Heart web yang masih bisa berubah (belum selesai/batal) atau
 * berubah dalam `windowDays` hari terakhir. Dipanggil cron (lihat cron.js).
 */
export async function syncHeartSheet({ windowDays = 45, supabase, fetchImpl = fetch, env = process.env, lockSleep } = {}) {
  const url = env.APPS_SCRIPT_URL;
  const key = env.APPS_SCRIPT_SECRET;
  if (!url || !key) return { message: "APPS_SCRIPT belum di-set", pushed: 0 };
  // Mode bayangan: data Heart masih milik sistem lama (tab HEART di LPH) → jangan dobel.
  if (String(env.HEART_SHADOW || "").trim().toLowerCase() === "true") return { message: "mode bayangan — dilewati", pushed: 0 };
  if (!gatewayIsProduction(env) && env.HEART_SHEET_FORCE !== "true") return { message: "sandbox — dilewati", pushed: 0 };
  if (!supabase) ({ supabase } = await import("../supabase.js"));
  const since = new Date(Date.now() - windowDays * 864e5).toISOString();
  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, order_code, status, paid_at, total_idr, admin_fee_idr, doku_channel, payment_method, payment_meta, refunded_at, product_name, custom_data, updated_at")
    .eq("game_slug", "heart-sky-service")
    .not("paid_at", "is", null)
    .or(`updated_at.gte.${since},status.in.(paid,fulfilling)`)
    .order("paid_at", { ascending: true })
    .limit(2000);
  if (error) throw new Error(`HEART WEB: ${error.message}`);
  if (!orders?.length) return { message: "tidak ada order", pushed: 0 };
  const ids = orders.map((o) => o.id);
  const hs = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e2 } = await supabase
      .from("heart_orders")
      .select("order_id, legacy_record_id, product_type, qty, event_days, customer_name, worker_id, worker_rate_snap, price_usd")
      .in("order_id", ids.slice(i, i + 200));
    if (e2) throw new Error(`HEART WEB: ${e2.message}`);
    hs.push(...(data || []));
  }
  const { data: ws } = await supabase.from("heart_workers").select("id, name");
  const wName = Object.fromEntries((ws || []).map((w) => [w.id, w.name]));
  const byId = Object.fromEntries(hs.map((h) => [h.order_id, h]));
  const rows = orders.map((o) => heartSheetRow(o, byId[o.id], wName[byId[o.id]?.worker_id])).filter(Boolean);
  if (!rows.length) return { message: "tidak ada baris web", pushed: 0 };
  // Kunci script LPH sedang dipakai aksi lain → coba lagi 2× (jeda 20–40 dtk) sebelum gagal.
  const body = JSON.stringify({ action: "upsert_heart_orders", key, rows });
  const { data } = await callWithLockRetry(
    async () => (await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "follow" })).json(),
    { label: "heart-web-sheet", sleep: lockSleep },
  );
  if (data.error) throw new Error(`HEART WEB Apps Script: ${data.error}`);
  return { message: `HEART WEB: ${rows.length} baris (baru ${data.inserted ?? "?"}, ubah ${data.updated ?? "?"})`, pushed: rows.length, ...data };
}
