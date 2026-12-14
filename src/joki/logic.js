// ═══════════════════════════════════════════════════════════
// Joki (Sky) — logika murni di atas MODEL DATA BARU (orders + jsky_*).
// Tahap A: payroll & slot dihitung ulang dari baris hasil migrasi untuk
// rekonsiliasi; Tahap B memakai fungsi yang sama untuk panel.
// Aturan = port persis getPayrollMonthlyJoki / getSlotsForOrder lama
// (lihat src/joki/legacy.js sebagai pembanding).
// ═══════════════════════════════════════════════════════════
import * as LG from "./legacy.js";

export const LEGACY_OTHER_SERVICES = ["Reborn Eden", "WL All Map", "WL Run", "Daily Task", "Shrine All Map", "Claim 100 Heart", "Dye Run", "Shard Run", "Season Quest", "Light Spirit Easy", "Light Spirit Hard", "Add Bot Heart"];

/** Nama layanan "Other" (products kategori other) + nama lama, urut terpanjang dulu (getOtherServiceNames). */
export function otherServiceNames(otherNames) {
  const names = [];
  for (const n of otherNames || []) {
    const nm = String(n || "").trim();
    if (nm && !names.includes(nm)) names.push(nm);
  }
  for (const n of LEGACY_OTHER_SERVICES) if (!names.includes(n)) names.push(n);
  names.sort((a, b) => b.length - a.length);
  return names;
}

export const parseServices = (label, others) => LG.parseServicesFromProduct(label, others);

/** promo_gifts [{name, qty}] → string lama "A x3 + B x1" (format JO_PROMO_GIFT). */
export function giftLabel(gifts) {
  return (gifts || []).map((g) => `${g.name} x${g.qty}`).join(" + ");
}

/** Bukti baru → baris bergaya JOKI_PROOF untuk port getSlotsForOrder. */
function proofRowsFor(record, proofs) {
  const rows = [["Time", "Record", "Worker", "Image", "Notes", "Type", "Service", "Day"]];
  for (const p of proofs) {
    if (p.deleted_at) continue;
    rows.push(["", record, p.worker_name || "", p.legacy_url || p.storage_path || "", p.notes || "", "photo", p.is_bonus ? `BONUS:${p.service}` : p.service, p.day == null ? p.legacy_day ?? "" : String(p.day)]);
  }
  return rows;
}

/** Slot per layanan (+ slot bonus) dari data baru. order: {product_label, promo_gifts}. */
export function slotsForOrder(order, proofs, others) {
  return LG.getSlotsForOrder("x", order.product_label, proofRowsFor("x", proofs), giftLabel(order.promo_gifts), others);
}

/** Order lengkap bila semua slot wajib (termasuk bonus) terisi (auto-complete uploadSlot lama). */
export function allSlotsFilled(slots) {
  let req = 0;
  let done = 0;
  for (const s of [...slots.services, ...slots.bonusServices]) {
    req += s.total;
    done += s.uploaded;
  }
  return req > 0 && done >= req;
}

const monthKey = (iso) => LG.monthKeyOf(new Date(iso));

/**
 * Payroll bulanan satu worker (port persis getPayrollMonthlyJoki) dari data baru.
 * @param worker nama worker
 * @param d {orders:[{order_id, created_at, paid, complaint, product_label, worker_name, split_worker_name,
 *            worker_cost_snap, rush_bonus_idr}], proofs:[{order_id, worker_name, service, is_bonus, legacy_url|storage_path, deleted_at}],
 *            finance:[{worker_name, happened_at, kind, amount_idr}], rates:{service: rate}, others:[...]}
 */
export function payrollMonthly(worker, d) {
  const months = {};
  const T = () => ({ delivery: 0, crCost: 0, otherCost: 0, bonus: 0, deduction: 0, payment: 0, withdraw: 0, pendingRefunds: 0, pendingRefundRequests: 0, rush: 0, delCount: 0, finCount: 0 });
  const byOrder = new Map();
  for (const p of d.proofs || []) {
    if (!byOrder.has(p.order_id)) byOrder.set(p.order_id, []);
    byOrder.get(p.order_id).push(p);
  }
  for (const o of d.orders || []) {
    if (!o.paid) continue;
    if (o.complaint === "refund") continue;
    if (!o.created_at) continue;
    const mk = monthKey(o.created_at);
    if (!months[mk]) months[mk] = T();
    const product = o.product_label || "";
    const snap = o.worker_cost_snap;
    const rate = snap != null && snap !== "" && !isNaN(Number(snap)) && Number(snap) >= 0 ? Number(snap) : LG.calcProductRate(product, d.rates || {});
    const svcs = LG.parseServicesFromProduct(product, d.others);
    let pTot = 0;
    for (const k in svcs) pTot += svcs[k];
    let myUp = 0;
    let totU = 0;
    for (const p of byOrder.get(o.order_id) || []) {
      if (p.deleted_at) continue;
      if (!(p.legacy_url || p.storage_path)) continue;
      if (!p.worker_name) continue;
      if (p.is_bonus) continue; // slot bonus tidak dibayar
      if (p.worker_name === worker) myUp++;
      totU++;
    }
    const hasSplit = !!o.split_worker_name;
    const isCurrent = o.worker_name === worker;
    let share;
    if (hasSplit) {
      if (isCurrent) share = rate;
      else continue;
    } else if (pTot > 0) {
      share = isCurrent ? Math.min(rate, Math.round((rate * (myUp + Math.max(0, pTot - totU))) / pTot)) : Math.min(rate, Math.round((rate * myUp) / pTot));
    } else {
      share = isCurrent ? rate : 0;
    }
    if (share <= 0) continue;
    const m = months[mk];
    m.delivery += share;
    if (product.indexOf("CR") >= 0 || product.indexOf("Candle") >= 0) m.crCost += share;
    else m.otherCost += share;
    // pendingRefunds = port PERSIS: kode lama membandingkan Complaint === "REFUND_REQUEST" (tanpa JSON),
    // padahal requestRefund menulis "REFUND_REQUEST:{json}" → di data nyata hampir selalu 0.
    // pendingRefundRequests = maksud sebenarnya (semua permintaan refund terbuka) untuk panel baru.
    if (isCurrent && o.complaint === "refund_request") {
      m.pendingRefundRequests++;
      if (o.refund_meta == null) m.pendingRefunds++;
    }
    const rushW = Number(o.rush_bonus_idr) || 0;
    let rush = 0;
    if (rushW > 0 && !hasSplit) {
      if (pTot > 0) {
        const whole = Number(o.worker_cost_snap) || rate;
        if (whole > 0) rush = Math.round((rushW * share) / whole);
      } else rush = rushW;
    }
    m.rush += rush;
    m.delCount++;
  }
  for (const f of d.finance || []) {
    if (f.worker_name !== worker || !f.happened_at) continue;
    const mk = monthKey(f.happened_at);
    if (!months[mk]) months[mk] = T();
    const amt = Number(f.amount_idr) || 0;
    const m = months[mk];
    m.finCount++;
    if (f.kind === "payment") m.payment += Math.abs(amt);
    else if (f.kind === "withdraw") m.withdraw += Math.abs(amt);
    else if (f.kind === "bonus") m.bonus += Math.abs(amt);
    else if (f.kind === "deduction") m.deduction += Math.abs(amt);
    else if (amt > 0) m.bonus += amt;
    else m.deduction += Math.abs(amt);
  }
  const out = [];
  for (const k in months) {
    const m = months[k];
    if (m.delivery === 0 && m.bonus === 0 && m.deduction === 0 && m.payment === 0 && !m.delCount && !m.finCount) continue;
    const total = m.delivery + m.bonus - m.deduction;
    const owed = Math.max(0, total);
    const paid = m.payment + m.withdraw;
    out.push({ monthKey: k, delivery: m.delivery, crCost: m.crCost, otherCost: m.otherCost, bonus: m.bonus, deduction: m.deduction, payment: m.payment, withdraw: m.withdraw, total, owed, paid, isPaid: paid >= owed && owed > 0, pendingRefunds: m.pendingRefunds, pendingRefundRequests: m.pendingRefundRequests, rush: m.rush, delCount: m.delCount, finCount: m.finCount });
  }
  out.sort((a, b) => b.monthKey.localeCompare(a.monthKey));
  return out;
}

/** Kolom payroll yang dibandingkan lama vs baru (selisih harus 0). */
export const PAYROLL_FIELDS = ["delivery", "crCost", "otherCost", "bonus", "deduction", "payment", "withdraw", "total", "owed", "paid", "isPaid", "pendingRefunds", "rush", "delCount", "finCount"];

/** Bandingkan dua hasil payroll (map worker → array bulan). Kembalikan baris selisih. */
export function payrollDiff(legacyByWorker, newByWorker) {
  const out = [];
  const workers = new Set([...Object.keys(legacyByWorker), ...Object.keys(newByWorker)]);
  for (const w of workers) {
    const a = Object.fromEntries((legacyByWorker[w] || []).map((m) => [m.monthKey, m]));
    const b = Object.fromEntries((newByWorker[w] || []).map((m) => [m.monthKey, m]));
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      for (const f of PAYROLL_FIELDS) {
        const x = Number(a[k]?.[f] ?? 0); // boolean → 0/1
        const y = Number(b[k]?.[f] ?? 0);
        if (x !== y) out.push({ worker: w, month: k, field: f, legacy: x, new: y, diff: y - x });
      }
    }
  }
  return out;
}
