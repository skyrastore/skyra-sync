// Penjaga bersama aksi order (panel admin: order-actions.js; tombol Telegram: telegram.js).
// Semua gagal-baca diperlakukan "tidak ada larangan": tabel yang belum dimigrasi tidak boleh
// membuat order tidak bisa diproses.
import { supabase } from "./supabase.js";
import { isSharingLead, isSharingMember, sharingRefundLocked, SHARING_REFUND_LOCK_MSG } from "./sharing.js";
import { preorderDueIdr } from "./preorder-diff.js";

async function eventStartOf(productId) {
  if (!productId) return null;
  try {
    const { data } = await supabase.from("products").select("event_start").eq("id", productId).maybeSingle();
    return data?.event_start || null;
  } catch {
    return null;
  }
}

/** Order Sharing yang sudah lunas, dalam 3 hari sebelum season mulai (atau sesudahnya) → pesan penolakan. */
export async function sharingRefundBlock(order, nowMs = Date.now()) {
  if (!order || (!isSharingMember(order) && !isSharingLead(order))) return null;
  if (!order.paid_at) return null; // belum pernah dibayar: membatalkan tidak merugikan tim
  return sharingRefundLocked(order, await eventStartOf(order.product_id), nowMs) ? SHARING_REFUND_LOCK_MSG : null;
}

/** Order pre-order yang masih kurang bayar (harga asli > harga pre-order) → pesan penolakan DONE. */
export async function preorderDueBlock(order) {
  if (!order?.product_id) return null;
  try {
    const { data: price, error } = await supabase.from("preorder_prices").select("final_price_idr").eq("product_id", order.product_id).maybeSingle();
    if (error || !price) return null;
    const [start, adj] = await Promise.all([
      eventStartOf(order.product_id),
      supabase.from("preorder_adjustments").select("state").eq("order_id", order.id).maybeSingle(),
    ]);
    const due = preorderDueIdr(order, price.final_price_idr, start, adj?.data?.state || null);
    return due > 0
      ? `Order pre-order ini masih kurang bayar Rp${due.toLocaleString("id-ID")} (harga asli lebih tinggi). Tagih dulu di panel › Lainnya › Selisih pre-order, lalu Tandai lunas. Owner bisa melewatinya di sana.`
      : null;
  } catch {
    return null;
  }
}
