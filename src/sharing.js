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

// Aturan owner 22/12/2026: order Sharing (lead maupun member) tidak bisa digagalkan / di-refund
// sejak 3 hari (72 jam) sebelum season mulai (products.event_start). Pernah terjadi lead minta
// refund setelah tim sudah berteman 3 hari, sehingga member harus mengulang masa berteman.
// Cermin web lib/sharing.ts sharingRefundLocked.
export const SHARING_REFUND_LOCK_MS = 72 * 60 * 60 * 1000;
export const SHARING_REFUND_LOCK_MSG =
  "Order Sharing tidak bisa digagalkan atau di-refund sejak 3 hari sebelum season mulai (tim sudah berteman). Kalau memang harus, hubungi owner.";

export function sharingRefundLocked(order, eventStart, nowMs = Date.now()) {
  if (!isSharingMember(order) && !isSharingLead(order)) return false;
  const start = eventStart ? Date.parse(eventStart) : NaN;
  return !Number.isNaN(start) && nowMs >= start - SHARING_REFUND_LOCK_MS;
}
