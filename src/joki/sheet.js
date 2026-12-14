// ═══════════════════════════════════════════════════════════
// Joki (Sky) — pembukuan order Joki WEB → LPH tab "JOKI WEB" (pola src/heart/sheet.js).
//
// Kolom A–J identik dengan tab JOKI lama di LPH (dibaca 15/12), supaya RINGKASAN cukup
// menjumlah JOKI!J + 'JOKI WEB'!J per tanggal:
//   A TANGGAL (tanggal bayar WIB) · B RECORD ID (kode order web) · C NAMA · D PRODUK ·
//   E WORKER · F BAYAR · G HARGA · H DITERIMA · I MODAL · J LABA · K STATUS · L DIPERBARUI
// Aturan:
//   DITERIMA: QRIS (GoPay) ≤ Rp100.000 → harga; > Rp100.000 → harga − ceil(0,7%) (sama tab JOKI);
//             PayPal → USD × 17.000; Wise / Saldo / lainnya → harga.
//   MODAL = worker_cost_snap (upah worker, termasuk bonus In Rush). Belum ada worker → kosong.
//   LABA = DITERIMA − MODAL. Batal / refund → DITERIMA, MODAL, LABA = 0.
// Order hasil migrasi (legacy_record_id) TIDAK ditulis — sudah ada di tab JOKI lama.
// Dilewati saat mode bayangan (data masih milik sistem lama) dan saat gateway sandbox.
// Sinkron = upsert per RECORD ID (kolom B) lewat Apps Script action "upsert_joki_orders".
// ═══════════════════════════════════════════════════════════

export const PAYPAL_RATE_IDR = 17000;
const QRIS_FEE_PCT = Number(process.env.QRIS_GOPAY_FEE_PCT) || 0.007;
const QRIS_FEE_TIER_IDR = Number(process.env.QRIS_GOPAY_FEE_TIER_IDR) || 100000;
const COUNTED = ["paid", "fulfilling", "done"];
const BAYAR = { qris_gopay: "QRIS", ipaymu: "QRIS", paypal: "PayPal", wise: "Wise", wallet: "Saldo", manual: "Manual" };
const STATUS = { paid: "dibayar", fulfilling: "diproses", done: "selesai", cancelled: "batal", expired: "kedaluwarsa", failed: "gagal", refunded: "refund", pending_payment: "belum bayar" };
const wibDate = (iso) => new Date(new Date(iso).getTime() + 7 * 3600e3).toISOString().slice(0, 10);

/** Satu baris JOKI WEB dari orders + jsky_orders (+ nama worker). null = tidak dibukukan. */
export function jokiSheetRow(order, j, workerName = null, now = new Date()) {
  if (!order || !j || j.legacy_record_id || !order.paid_at) return null;
  const total = Math.round(Number(order.total_idr) || 0);
  const method = String(order.payment_method || "").toLowerCase();
  const refunded = !!order.refunded_at || order.status === "refunded" || j.complaint === "refund";
  const counted = COUNTED.includes(order.status) && !refunded && j.queue_status !== "cancelled";
  let diterima = total;
  if (method === "qris_gopay" || method === "ipaymu") diterima = total > QRIS_FEE_TIER_IDR ? total - Math.ceil(total * QRIS_FEE_PCT) : total;
  else if (method === "paypal") {
    const usd = Number(order.payment_meta?.usd_total ?? order.payment_meta?.usd);
    diterima = Number.isFinite(usd) && usd > 0 ? Math.round(usd * PAYPAL_RATE_IDR) : total;
  }
  const snap = j.worker_cost_snap == null ? null : Math.round(Number(j.worker_cost_snap));
  return {
    tanggal: wibDate(order.paid_at),
    kode: order.order_code,
    nama: j.customer_name || order.custom_data?.buyer_name || "",
    produk: j.product_label || order.product_name || "",
    worker: workerName || "",
    bayar: BAYAR[method] || method || "",
    harga: total,
    diterima: counted ? diterima : 0,
    modal: counted ? (j.worker_id ? snap : null) : 0,
    laba: counted ? (j.worker_id && snap != null ? diterima - snap : null) : 0,
    status: refunded ? "refund" : STATUS[order.status] || order.status,
    diperbarui: new Date(now).toISOString(),
  };
}

function gatewayIsProduction(env = process.env) {
  return (env.DOKU_ENV || "sandbox").toLowerCase() === "production" || (env.IPAYMU_ENV || "sandbox").toLowerCase() === "production";
}

export async function syncJokiSheet({ windowDays = 45, supabase, fetchImpl = fetch, env = process.env } = {}) {
  const url = env.APPS_SCRIPT_URL;
  const key = env.APPS_SCRIPT_SECRET;
  if (!url || !key) return { message: "APPS_SCRIPT belum di-set", pushed: 0 };
  if (String(env.JOKI_SHADOW || "").trim().toLowerCase() === "true") return { message: "mode bayangan — dilewati", pushed: 0 };
  if (!gatewayIsProduction(env) && env.JOKI_SHEET_FORCE !== "true") return { message: "sandbox — dilewati", pushed: 0 };
  if (!supabase) ({ supabase } = await import("../supabase.js"));
  const since = new Date(Date.now() - windowDays * 864e5).toISOString();
  const { data: orders, error } = await supabase
    .from("orders")
    .select("id, order_code, status, paid_at, total_idr, payment_method, payment_meta, refunded_at, product_name, custom_data, updated_at")
    .eq("game_slug", "joki-sky")
    .not("paid_at", "is", null)
    .gte("updated_at", since)
    .order("paid_at", { ascending: true })
    .limit(2000);
  if (error) throw new Error(`JOKI WEB: ${error.message}`);
  // Order yang masih berjalan lebih lama dari jendela tetap ikut (modal bisa berubah saat assign).
  const { data: open } = await supabase.from("orders").select("id, order_code, status, paid_at, total_idr, payment_method, payment_meta, refunded_at, product_name, custom_data, updated_at").eq("game_slug", "joki-sky").in("status", ["paid", "fulfilling"]).limit(2000);
  const byId = new Map([...(orders || []), ...(open || [])].map((o) => [o.id, o]));
  const all = [...byId.values()].filter((o) => o.paid_at);
  if (!all.length) return { message: "tidak ada order", pushed: 0 };
  const ids = all.map((o) => o.id);
  const js = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e2 } = await supabase.from("jsky_orders").select("order_id, legacy_record_id, product_label, customer_name, worker_id, split_worker_id, worker_cost_snap, queue_status, complaint").in("order_id", ids.slice(i, i + 200));
    if (e2) throw new Error(`JOKI WEB: ${e2.message}`);
    js.push(...(data || []));
  }
  const { data: ws } = await supabase.from("jsky_workers").select("id, name");
  const wName = Object.fromEntries((ws || []).map((w) => [w.id, w.name]));
  const jBy = Object.fromEntries(js.map((j) => [j.order_id, j]));
  const rows = all.map((o) => jokiSheetRow(o, jBy[o.id], wName[jBy[o.id]?.worker_id])).filter(Boolean);
  if (!rows.length) return { message: "tidak ada baris web", pushed: 0 };
  const res = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "upsert_joki_orders", key, rows }), redirect: "follow" });
  const data = await res.json();
  if (data.error) throw new Error(`JOKI WEB Apps Script: ${data.error}`);
  return { message: `JOKI WEB: ${rows.length} baris (baru ${data.inserted ?? "?"}, ubah ${data.updated ?? "?"})`, pushed: rows.length, ...data };
}
