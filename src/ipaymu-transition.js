// Mesin status callback iPaymu (audit 14/12/2026). Murni → mudah dites.
// order: { status, refunded_at }, newStatus: hasil mapIpaymuStatus.
// → { apply: boolean, info: string, alert?: boolean }
const UNPAID = ["pending_payment", "expired", "cancelled"];

export function ipaymuTransition(order, newStatus) {
  const cur = String(order?.status || "");
  const refunded = !!order?.refunded_at;
  if (newStatus === "paid") {
    if (cur === "paid") return { apply: false, info: "already paid" };
    if (refunded) return { apply: false, info: "refunded", alert: true };
    if (UNPAID.includes(cur)) return { apply: true, info: "paid" };
    if (cur === "done" || cur === "fulfilling") return { apply: false, info: "already fulfilled" };
    return { apply: false, info: `ignored (${cur})`, alert: true };
  }
  // expired / cancelled / failed dari iPaymu hanya boleh menutup order yang belum dibayar.
  if (cur === "pending_payment" && !refunded) return { apply: true, info: newStatus };
  // iPaymu bilang refund/gagal padahal order sudah dibayar → jangan ubah status, tapi beri tahu admin
  // (bisa refund/chargeback dari sisi iPaymu).
  const paidLike = ["paid", "fulfilling", "done"].includes(cur);
  return { apply: false, info: `ignored ${newStatus} (${cur})`, alert: paidLike && ["refunded", "failed"].includes(newStatus) };
}
