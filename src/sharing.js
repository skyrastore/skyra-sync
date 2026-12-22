// Kursi "Sharing Member <Season>" (game sky-via-gift): bagian dari Triple Pass yang dibagi 3.
// Gift pass-nya dikirim oleh LEAD (pembeli lain), bukan gifter Skyra → order ini tidak ikut
// alur gifter (pilih gifter, Friend Added/Need Add, ADD LIST di sheet).
// Cermin web lib/sharing.ts (sharingProduct) dan SQL public.sharing_role().
const MEMBER_RE = /^\s*sharing\s+member\s+\S/i;
const LEAD_RE = /^\s*sharing\s+lead\s+\S/i;

export function isSharingMember(order) {
  return !!order && order.game_slug === "sky-via-gift" && MEMBER_RE.test(String(order.product_name || ""));
}
export function isSharingLead(order) {
  return !!order && order.game_slug === "sky-via-id" && LEAD_RE.test(String(order.product_name || ""));
}

// Aturan owner 22/12/2026: order Sharing tidak bisa digagalkan / di-refund sejak 3 hari (72 jam)
// sebelum season mulai (products.event_start). Pernah terjadi lead minta refund setelah tim sudah
// berteman 3 hari, sehingga member harus mengulang masa berteman.
// Yang dilindungi adalah REKAN SETIM, jadi kunci hanya berlaku untuk order yang sudah satu tim dengan
// orang lain: member yang timnya punya lead aktif, atau lead yang timnya sudah punya member aktif.
// Member tanpa tim, tim tanpa lead, dan lead yang belum punya member tetap bisa di-refund.
// Jalan keluar: owner membuka kunci per order dari panel (tabel sharing_refund_unlocks, dengan alasan).
// Cermin web lib/sharing.ts sharingRefundLocked. Pemeriksaan tim + kunci owner: order-guards.js.
export const SHARING_REFUND_LOCK_MS = 72 * 60 * 60 * 1000;
export const SHARING_REFUND_LOCK_MSG =
  "Order Sharing ini sudah satu tim dan season mulai kurang dari 3 hari lagi (atau sudah mulai), jadi tidak bisa digagalkan atau di-refund. Owner bisa membuka kuncinya di detail order (Buka kunci refund).";
export const SHARING_REFUND_LOCK_TG_MSG =
  "Order Sharing sudah satu tim dan season mulai < 3 hari lagi: tidak bisa digagalkan / di-refund dari Telegram. Minta owner lewat panel.";

export function sharingRefundWindowClosed(eventStart, nowMs = Date.now()) {
  const start = eventStart ? Date.parse(eventStart) : NaN;
  return !Number.isNaN(start) && nowMs >= start - SHARING_REFUND_LOCK_MS;
}

/** role: "lead" | "member". inTeam/hasLead/members = keadaan tim order ini (anggota AKTIF saja). */
export function sharingRefundLocked({ role, inTeam, hasLead, members, eventStart, nowMs = Date.now() }) {
  if (!inTeam || !sharingRefundWindowClosed(eventStart, nowMs)) return false;
  return role === "member" ? !!hasLead : members > 0;
}
