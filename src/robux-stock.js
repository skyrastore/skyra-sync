// Robux USN (roblox-username) — stok Robux milik owner (migrasi web 2026122130).
// Sumber kebenaran stok & modal Robux sendiri = tabel panel (robux_stock_lots /
// robux_stock_allocations), BUKAN baris STOK ROBUX USN di LPH › STOK ALL.
// DB yang memutuskan sumber saat order dibayar (trigger trg_orders_robux_own_stock):
//   payment_meta.fulfil_source = 'own_stock' → owner kirim manual dari stok sendiri
//                              = 'adstore'   → beli di adstore seperti biasa
// Modul ini:
//   - sendRobuxStockAlerts: notif Telegram "stok kurang" SEKALI per order
//     (antrean robux_stock_alerts, sent_at diisi sebelum dikirim).
//   - ownStockModalIdr: total modal alokasi aktif order (ORDER WEB, cost_idr).
// Tabel stok hanya terbaca service_role; chat Telegram = owner.
// supabase.js / telegram.js dimuat malas (lazy): sheet-sync.js mengimpor modul ini, dan
// telegram.js menarik uniplay.js yang butuh env saat impor.
const defaultDb = async () => (await import("./supabase.js")).supabase;
const defaultNotify = async (text) => (await import("./telegram.js")).notifyAdmin(text);

export const ROBUX_USN_SLUG = "roblox-username";

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const fmtNum = (n) => Math.round(Number(n) || 0).toLocaleString("id-ID");
const missingTable = (e) => !!e && (e.code === "42P01" || e.code === "PGRST205");

export function isOwnStockOrder(o) {
  return o?.game_slug === ROBUX_USN_SLUG && o?.payment_meta?.fulfil_source === "own_stock";
}

export function robuxStockAlertText(a) {
  const left = Math.max(0, Number(a.robux_left) || 0);
  return `⚠️ Stok Robux ${left > 0 ? "kurang" : "habis"} (sisa ${fmtNum(left)}, butuh ${fmtNum(a.robux_needed)}). Order <code>${esc(a.order_code)}</code> lewat adstore.`;
}

let alertBusy = false;
export async function sendRobuxStockAlerts({ db = null, notify = defaultNotify } = {}) {
  if (alertBusy) return { sent: 0, skipped: "busy" };
  alertBusy = true;
  try {
    db = db || (await defaultDb());
    const { data, error } = await db
      .from("robux_stock_alerts")
      .select("order_id, order_code, robux_needed, robux_left")
      .is("sent_at", null)
      .order("created_at", { ascending: true })
      .limit(20);
    if (error) {
      if (!missingTable(error)) console.error("[robux-stock] baca alert gagal:", error.message);
      return { sent: 0 };
    }
    let sent = 0;
    for (const a of data || []) {
      // Klaim dulu (sekali saja), baru kirim: lebih baik satu notif hilang daripada spam berulang.
      const { data: claimed, error: upErr } = await db
        .from("robux_stock_alerts")
        .update({ sent_at: new Date().toISOString() })
        .eq("order_id", a.order_id)
        .is("sent_at", null)
        .select("order_id");
      if (upErr || !claimed || claimed.length === 0) continue;
      try {
        await notify(robuxStockAlertText(a));
        sent++;
      } catch (e) {
        console.error(`[robux-stock] notif ${a.order_code} gagal:`, e?.message || e);
      }
    }
    return { sent };
  } finally {
    alertBusy = false;
  }
}

/** Total modal Rp (alokasi aktif) order stok sendiri; null bila bukan / tidak terbaca. */
export async function ownStockModalIdr(order, db = null) {
  if (!isOwnStockOrder(order) || !order.id) return null;
  db = db || (await defaultDb());
  const { data, error } = await db.from("robux_stock_allocations").select("modal_idr").eq("order_id", order.id).is("released_at", null);
  if (error) {
    console.warn(`[robux-stock] modal ${order.order_code} gagal dibaca:`, error.message);
    return null;
  }
  if (!data || data.length === 0) return null;
  return Math.round(data.reduce((s, r) => s + (Number(r.modal_idr) || 0), 0));
}
