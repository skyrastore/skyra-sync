// Penjaga bersama aksi order (panel admin: order-actions.js; tombol Telegram: telegram.js).
// Semua gagal-baca diperlakukan "tidak ada larangan": tabel yang belum dimigrasi tidak boleh
// membuat order tidak bisa diproses.
import { supabase } from "./supabase.js";
import { isSharingLead, isSharingMember, sharingRefundLocked, SHARING_REFUND_LOCK_MSG, SHARING_REFUND_LOCK_TG_MSG } from "./sharing.js";
import { preorderDueIdr, preorderFinalFor } from "./preorder-diff.js";

async function eventStartOf(productId) {
  if (!productId) return null;
  try {
    const { data } = await supabase.from("products").select("event_start").eq("id", productId).maybeSingle();
    return data?.event_start || null;
  } catch {
    return null;
  }
}

const ACTIVE = ["paid", "fulfilling", "done"];

/** Keadaan tim satu order sharing: { inTeam, hasLead, members } (anggota aktif saja). */
async function teamStateOf(order, role) {
  const none = { inTeam: false, hasLead: false, members: 0 };
  let team = null;
  if (role === "lead") {
    const { data } = await supabase.from("sharing_teams").select("id, lead_order_id").eq("lead_order_id", order.id).maybeSingle();
    team = data || null;
  } else {
    const { data: seat } = await supabase.from("sharing_team_members").select("team_id").eq("order_id", order.id).maybeSingle();
    if (!seat) return none;
    const { data } = await supabase.from("sharing_teams").select("id, lead_order_id").eq("id", seat.team_id).maybeSingle();
    team = data || null;
  }
  if (!team) return none;
  const { data: seats } = await supabase.from("sharing_team_members").select("order_id").eq("team_id", team.id);
  const ids = [team.lead_order_id, ...(seats || []).map((x) => x.order_id)].filter(Boolean);
  const { data: rows } = ids.length ? await supabase.from("orders").select("id, status").in("id", ids) : { data: [] };
  const active = new Set((rows || []).filter((r) => ACTIVE.includes(r.status)).map((r) => r.id));
  return {
    inTeam: true,
    hasLead: !!team.lead_order_id && active.has(team.lead_order_id),
    members: (seats || []).filter((x) => active.has(x.order_id) && x.order_id !== order.id).length + (role === "member" ? 1 : 0),
  };
}

/**
 * Order Sharing yang tidak boleh digagalkan / di-refund sekarang → pesan penolakan; selain itu null.
 * Terkunci hanya kalau: sudah pernah dibayar, belum berstatus failed (order yang sudah gagal sebelum
 * kunci tetap bisa di-refund), dalam 3 hari sebelum season mulai atau sesudahnya, DAN sudah satu tim
 * dengan orang lain (lihat sharing.js). opts.telegram: jalur Telegram tidak menghormati kunci yang
 * dibuka owner (owner harus lewat panel).
 */
export async function sharingRefundBlock(order, opts = {}) {
  if (!order || !order.paid_at || order.status === "failed") return null;
  const role = isSharingLead(order) ? "lead" : isSharingMember(order) ? "member" : null;
  if (!role) return null;
  try {
    const eventStart = await eventStartOf(order.product_id);
    const state = await teamStateOf(order, role);
    if (!sharingRefundLocked({ role, ...state, eventStart, nowMs: opts.nowMs ?? Date.now() })) return null;
    if (opts.telegram) return SHARING_REFUND_LOCK_TG_MSG;
    const { data: unlock } = await supabase.from("sharing_refund_unlocks").select("order_id").eq("order_id", order.id).maybeSingle();
    return unlock ? null : SHARING_REFUND_LOCK_MSG;
  } catch {
    return null;
  }
}

/** Order pre-order yang masih kurang bayar (harga asli > harga pre-order) → pesan penolakan DONE. */
export async function preorderDueBlock(order) {
  if (!order?.product_id) return null;
  try {
    const { data: price, error } = await supabase.from("preorder_prices").select("final_price_idr, final_price_vip_idr").eq("product_id", order.product_id).maybeSingle();
    if (error || !price) return null;
    const [start, adj] = await Promise.all([
      eventStartOf(order.product_id),
      supabase.from("preorder_adjustments").select("state").eq("order_id", order.id).maybeSingle(),
    ]);
    const due = preorderDueIdr(order, preorderFinalFor(order, price), start, adj?.data?.state || null);
    return due > 0
      ? `Order pre-order ini masih kurang bayar Rp${due.toLocaleString("id-ID")} (harga asli lebih tinggi). Tagih dulu di panel › Lainnya › Selisih pre-order, lalu Tandai lunas. Owner bisa melewatinya di sana.`
      : null;
  } catch {
    return null;
  }
}
