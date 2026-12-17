// Tanpa import supabase.js (klien DB selalu dioper pemanggil) supaya bisa dipakai
// gopay-notify.js yang klien DB-nya disuntik.
// Order Heart/Joki yang DIBATALKAN PEMBELI saat belum dibayar (web: lib/buyer-cancel.ts)
// lalu tetap dibayar lewat QR yang tersimpan. Tidak ada kolom "dibatalkan oleh" di orders;
// satu-satunya jejak yang ditulis buyer-cancel adalah baris admin_audit_log
// (source heart_buyer / jsky_buyer, action *_buyer_cancel, before pending_payment →
// after cancelled). Syarat (semua wajib):
//   - status order 'cancelled', paid_at kosong, refunded_at kosong (belum pernah dibayar);
//   - ada baris audit pembatalan oleh pembeli untuk order itu.
// Batal oleh admin (cancel_pending / heart_cancel / jsky_cancel) tidak menulis baris itu,
// jadi tidak pernah lolos. Baris audit ditulis best-effort oleh web: kalau tidak ada /
// gagal dibaca → dianggap BUKAN batal pembeli (perilaku lama, aman).
export const BUYER_CANCEL_SOURCES = ["heart_buyer", "jsky_buyer"];
export const BUYER_CANCEL_ACTIONS = ["heart_buyer_cancel", "jsky_buyer_cancel"];

export const neverPaidCancelled = (o) => !!o && o.status === "cancelled" && !o.paid_at && !o.refunded_at;

export const isBuyerCancelAudit = (row) =>
  !!row &&
  BUYER_CANCEL_SOURCES.includes(row.source) &&
  BUYER_CANCEL_ACTIONS.includes(row.action) &&
  row.before?.status === "pending_payment" &&
  row.after?.status === "cancelled";

export async function buyerCancelledUnpaid(order, db) {
  if (!db || !neverPaidCancelled(order) || !order.id) return false;
  try {
    const { data, error } = await db
      .from("admin_audit_log")
      .select("order_id, source, action, before, after")
      .eq("order_id", order.id)
      .in("action", BUYER_CANCEL_ACTIONS)
      .limit(5);
    if (error) {
      console.warn("[buyer-cancelled] baca audit gagal:", error.message);
      return false;
    }
    return (data || []).some(isBuyerCancelAudit);
  } catch (e) {
    console.warn("[buyer-cancelled] baca audit gagal:", e?.message || e);
    return false;
  }
}
