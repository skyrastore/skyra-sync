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
export function payrollMonthly(worker, d, opts = {}) {
  // opts.rows / opts.fin (opsional): kumpulkan rincian per order & per entri finance (panel worker
  // "rincian per order"). Tidak mengubah hasil agregat sama sekali.
  const rowsOut = Array.isArray(opts.rows) ? opts.rows : null;
  const finOut = Array.isArray(opts.fin) ? opts.fin : null;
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
    if (rowsOut) rowsOut.push({ order_id: o.order_id, monthKey: mk, share, rush, cr: product.indexOf("CR") >= 0 || product.indexOf("Candle") >= 0, product_label: product, split: hasSplit });
  }
  for (const f of d.finance || []) {
    if (f.worker_name !== worker || !f.happened_at) continue;
    const mk = monthKey(f.happened_at);
    if (!months[mk]) months[mk] = T();
    const amt = Number(f.amount_idr) || 0;
    const m = months[mk];
    m.finCount++;
    if (finOut) finOut.push({ id: f.id ?? null, monthKey: mk, kind: f.kind, amount_idr: amt, note: f.note ?? null, happened_at: f.happened_at });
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

// ═══════════════════════════════════════════════════════════
// TAHAP B — aturan operasional (port fungsi lama, murni & dites).
// ═══════════════════════════════════════════════════════════
export const WIB_OFFSET_MS = 7 * 3600 * 1000;
export const INRUSH_CATEGORY = "in_rush";
export const CATEGORIES = ["cr", "other", "inrush"];
export const OPEN_COL = { cr: "open_cr", other: "open_other", inrush: "open_inrush" };
export const ACTIVE_QUEUE = ["waiting", "running"];

/** _jIsCR / isCR lama: label mengandung "CR" atau "Candle". */
export const isCR = (label) => !!label && (String(label).indexOf("CR") >= 0 || String(label).indexOf("Candle") >= 0);
/** _jIsInRushProduct lama. */
export const isInRushLabel = (label) => !!label && String(label).indexOf("In Rush ") >= 0;
/** Kategori worker untuk satu order: inrush > cr > other (previewResignMigrationJoki). */
export function orderCategory(j) {
  if (j?.inrush || isInRushLabel(j?.product_label)) return "inrush";
  return isCR(j?.product_label) ? "cr" : "other";
}

export const monthKeyWib = (d = new Date()) => new Date(new Date(d).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 7);

/** _getInRushWindow lama: buka bila jam WIB < deadline (11) ATAU ≥ jam reset. */
export function inRushWindow(now = new Date(), resetHour = 14, deadlineHour = 11) {
  const w = new Date(new Date(now).getTime() + WIB_OFFSET_MS);
  const h = w.getUTCHours();
  const m = w.getUTCMinutes();
  const reset = Number.isInteger(resetHour) && resetHour >= 0 && resetHour <= 23 ? resetHour : 14;
  const open = h < deadlineHour || h >= reset;
  let minutesLeft = 0;
  let reopenMsg = "";
  if (open) {
    if (h < deadlineHour) minutesLeft = (deadlineHour - h) * 60 - m;
  } else {
    minutesLeft = (reset - h - 1) * 60 + (60 - m);
    reopenMsg = `Buka lagi ${String(reset).padStart(2, "0")}:00 WIB`;
  }
  return { open, wibHour: h, wibMinute: m, deadlineHour, resetHour: reset, minutesLeft: Math.max(0, minutesLeft), reopenMsg };
}

/** Worker "aktif" lama = status Running/Open (bukan Holiday/Resigning) → active + running. */
export const workerActive = (w) => !!w && w.status === "active" && (w.work_status || "running") === "running";

/** getOpenWorkers(product, category) lama → daftar worker (urutan sort_order). */
export function openWorkers(workers, label, inrush = false) {
  const cr = isCR(label);
  return (workers || []).filter((w) => {
    if (!workerActive(w)) return false;
    if (inrush) return !!w.open_inrush;
    if (label) return cr ? !!w.open_cr : !!w.open_other;
    return true;
  });
}

/**
 * findWorker lama (round-robin global LAST_JOKI_WORKER). In Rush STRICT (tanpa fallback);
 * non-rush tanpa worker buka → semua worker aktif. Kembalikan {worker, nextIndex} / {worker:null}.
 */
export function findWorker(workers, label, inrush, last = -1) {
  let open = openWorkers(workers, label, inrush);
  if (!open.length) {
    if (inrush) return { worker: null, reason: "inrush_closed" };
    open = (workers || []).filter(workerActive);
    if (!open.length) return { worker: null, reason: "no_active" };
  }
  const lastN = Number.isInteger(last) ? last : parseInt(last, 10);
  const next = ((Number.isFinite(lastN) ? lastN : -1) + 1) % open.length;
  return { worker: open[next], nextIndex: next };
}

/**
 * Router saat paid (submitCombinedJokiOrder + markOrderPaid lama):
 *  1. reorder → worker lama (harus aktif; In Rush harus buka In Rush)
 *  2. pilihan pembeli bila worker itu buka kategori order
 *  3. round-robin (findWorker)
 */
export function routeOrder({ j, workers, prevWorkerId = null, last = -1 }) {
  const label = j.product_label;
  const inrush = !!j.inrush;
  if (prevWorkerId) {
    const pw = (workers || []).find((w) => w.id === prevWorkerId);
    if (pw && workerActive(pw) && (!inrush || pw.open_inrush)) return { worker: pw, kind: "reorder" };
  }
  if (j.preferred_worker_id) {
    const open = openWorkers(workers, label, inrush);
    const pw = open.find((w) => w.id === j.preferred_worker_id);
    if (pw) return { worker: pw, kind: "preferred" };
  }
  const r = findWorker(workers, label, inrush, last);
  if (!r.worker) return { worker: null, reason: r.reason };
  return { worker: r.worker, kind: "new", nextIndex: r.nextIndex };
}

/**
 * Snapshot upah worker (submitCombinedJokiOrder lama):
 *  perservice → calcProductRate(label, rates) (tarif In Rush sudah termasuk +5k)
 *  percentage → round(pct/100 × max(0, harga+voucher − rush)) + rush
 */
export function costSnapshot({ mode = "perservice", pct = 70, label, rates = {}, baseIdr = 0, rushBonus = 0 }) {
  if (String(mode).toLowerCase() === "percentage") {
    const p = Number(pct) > 0 && Number(pct) < 100 ? Number(pct) : 70;
    return Math.round((p / 100) * Math.max(0, Number(baseIdr) - Number(rushBonus))) + Number(rushBonus || 0);
  }
  return LG.calcProductRate(label || "", rates);
}

/** "yyyy-MM-dd HH:mm:ss" WIB (RatesVersion lama). */
export function ratesVersion(now = new Date()) {
  return new Date(new Date(now).getTime() + WIB_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Validasi & susun order (port submitCombinedJokiOrder, bagian harga/layanan/In Rush/promo).
 * catalog: [{name, price_idr, usd_price, category}] (products joki-sky). promoRules: hasil
 * activeRules(). Kembalikan {ok, error?} atau {ok:true, product_label, items, total_idr, total_usd,
 * inrush, rush_count, rush_bonus_idr, promo_gifts}.
 */
export function buildOrderDraft({ services, catalog, promoRules = [], now = new Date(), resetHour = 14, deadlineHour = 11, inrushFee = 5000, maxQty = 20 }) {
  if (!Array.isArray(services) || !services.length) return { ok: false, error: "No services." };
  const byName = new Map((catalog || []).map((p) => [String(p.name).trim(), p]));
  let totalIdr = 0;
  let totalUsd = 0;
  let inrush = false;
  let rushCount = 0;
  const names = [];
  const items = [];
  for (const sv of services) {
    const nm = String(sv?.name || "").trim();
    if (!nm) return { ok: false, error: "Invalid service entry." };
    const qm = nm.match(/\s+(\d+)x\s*$/i);
    const qty = qm ? parseInt(qm[1], 10) : Number(sv.qty) || 1;
    if (!(qty >= 1 && qty <= maxQty)) return { ok: false, error: `Invalid quantity for ${nm}` };
    const base = qm ? nm.replace(/\s+\d+x\s*$/i, "").trim() : nm;
    const p = byName.get(base);
    if (!p) return { ok: false, error: `Unknown service: ${base}` };
    const isRush = p.category === INRUSH_CATEGORY;
    if (isRush) {
      inrush = true;
      rushCount += qty;
    }
    totalIdr += Number(p.price_idr) * qty;
    totalUsd += Number(p.usd_price || 0) * qty;
    names.push(qty > 1 ? `${base} ${qty}x` : base);
    items.push({ service: base, category: p.category, qty, days: p.amount ?? null, unit_idr: Number(p.price_idr), unit_usd: Number(p.usd_price || 0) });
  }
  if (inrush) {
    const w = inRushWindow(now, resetHour, deadlineHour);
    if (!w.open) return { ok: false, error: `In Rush is closed until ${String(w.resetHour).padStart(2, "0")}:00 WIB. Last order ${String(w.deadlineHour).padStart(2, "0")}:00 WIB.`, code: "inrush_closed" };
  }
  const promo = LG.applyBundlePromos(services.map((s) => ({ name: s.name, qty: s.qty })), promoRules);
  return {
    ok: true,
    product_label: names.join(" + "),
    items,
    total_idr: totalIdr,
    total_usd: Math.round(totalUsd * 100) / 100,
    inrush,
    rush_count: rushCount,
    rush_bonus_idr: rushCount * inrushFee,
    promo_gifts: promo.bonusItems.map((b) => ({ name: b.name, qty: b.qty })),
  };
}

/** Aturan promo aktif dari baris jsky_promo_rules (format = getActivePromoBundleRules lama). */
export function activeRules(rows, now = Date.now()) {
  const t = typeof now === "number" ? now : new Date(now).getTime();
  const out = [];
  for (const r of rows || []) {
    if (!r.active) continue;
    if (r.start_date && new Date(`${String(r.start_date).slice(0, 10)}T00:00:00+07:00`).getTime() > t) continue;
    if (r.end_date && new Date(`${String(r.end_date).slice(0, 10)}T23:59:59+07:00`).getTime() < t) continue;
    const gifts = (Array.isArray(r.gifts) ? r.gifts : []).filter((g) => g && g.name && Number(g.qty) > 0).map((g) => ({ name: String(g.name).trim(), qty: Number(g.qty) }));
    if (!r.trigger_service || !(Number(r.trigger_qty) > 0) || !gifts.length) continue;
    out.push({ ruleId: r.rule_id, triggerService: String(r.trigger_service).trim(), triggerQty: Number(r.trigger_qty), gifts, notes: r.notes || "" });
  }
  return out;
}

/** _validateBundleRule lama. */
export function validateBundleRule(p) {
  p = p || {};
  const ruleId = String(p.rule_id ?? p.ruleId ?? "").trim();
  if (!ruleId || !/^[A-Z0-9_-]{2,30}$/i.test(ruleId)) return { ok: false, message: "RuleID: 2-30 chars (A-Z, 0-9, _, -)" };
  const trig = String(p.trigger_service ?? p.triggerService ?? "").trim();
  if (!trig) return { ok: false, message: "Trigger service required" };
  const tq = parseInt(p.trigger_qty ?? p.triggerQty, 10);
  if (!(tq >= 1 && tq <= 50)) return { ok: false, message: "Trigger qty 1-50" };
  let raw = p.gifts;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ok: false, message: "Gifts harus JSON [{name, qty}]" };
    }
  }
  if (!Array.isArray(raw) || !raw.length) return { ok: false, message: "At least 1 gift required" };
  if (raw.length > 10) return { ok: false, message: "Max 10 gifts per rule" };
  const gifts = [];
  for (let i = 0; i < raw.length; i++) {
    const gn = String(raw[i]?.name || "").trim();
    const gq = parseInt(raw[i]?.qty, 10);
    if (!gn) return { ok: false, message: `Gift ${i + 1}: service required` };
    if (!(gq >= 1 && gq <= 50)) return { ok: false, message: `Gift ${i + 1} qty 1-50` };
    gifts.push({ name: gn, qty: gq });
  }
  const sd = String(p.start_date ?? p.startDate ?? "").trim().slice(0, 10);
  const ed = String(p.end_date ?? p.endDate ?? "").trim().slice(0, 10);
  for (const d of [sd, ed]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return { ok: false, message: "Tanggal format YYYY-MM-DD" };
  if (sd && ed && sd >= ed) return { ok: false, message: "End date must be after start" };
  return { ok: true, rule_id: ruleId.toUpperCase(), trigger_service: trig, trigger_qty: tq, gifts, start_date: sd || null, end_date: ed || null, notes: String(p.notes || "").slice(0, 200) || null, active: p.active === true || String(p.active).toLowerCase() === "true" };
}

// ── Slot foto ──
/** Jumlah slot NON-bonus yang sudah terisi (dipakai refund/split lama: slotInfo.services). */
export const servicesUploaded = (slots) => slots.services.reduce((a, s) => a + s.uploaded, 0);
export const servicesTotal = (slots) => slots.services.reduce((a, s) => a + s.total, 0);
/** Ringkas progres termasuk bonus (mark_done lama). */
export function slotProgress(slots) {
  let req = 0;
  let done = 0;
  for (const s of [...slots.services, ...slots.bonusServices]) {
    req += s.total;
    done += s.uploaded;
  }
  return { required: req, done, complete: req > 0 && done >= req };
}

/**
 * Cek upload satu slot (port uploadSlot lama, sebelum menyimpan).
 * order {product_label, promo_gifts}, slots = slotsForOrder(...). Kembalikan pesan tolak atau null.
 */
export function slotUploadError({ order, slots, service, day, isBonus, others, proofs = null, skyDayStartMs = null, resetHour = 15, cap = null }) {
  const why = slotUploadErrorBase({ order, slots, service, day, isBonus, others });
  if (why) return why;
  const svc = String(service || "").trim();
  // Aturan 16/12 (owner): boleh upload susulan hari yang terlewat, tapi jumlah slot terisi per
  // layanan (bonus terpisah) tidak boleh melebihi jumlah hari Sky sejak order diterima worker.
  if (cap != null) {
    if (uploadedCount(slots, svc, isBonus) >= cap) return dayCapMessage(svc, isBonus, cap, resetHour);
    return null;
  }
  // Kompatibel lama (tanpa cap): maks 1 foto per layanan per hari Sky.
  if (proofs && skyDayStartMs != null && uploadedThisSkyDay(proofs, svc, isBonus, skyDayStartMs)) return dayLimitMessage(svc, isBonus, resetHour);
  return null;
}
/**
 * Batas lama (tahap 2): maks 1 foto per layanan (per order, bonus terpisah) per hari Sky.
 * Hanya foto upload baru (source 'live', belum dihapus) yang dihitung — foto lama/migrasi tidak.
 * Tidak dipakai lagi oleh upload (diganti batas hari berjalan), disimpan untuk kompatibilitas.
 */
export function uploadedThisSkyDay(proofs, service, isBonus, skyDayStartMs) {
  return (proofs || []).some((p) => !p.deleted_at && (p.source || "live") === "live" && p.service === service && !!p.is_bonus === !!isBonus && new Date(p.uploaded_at).getTime() >= skyDayStartMs);
}
export function dayLimitMessage(service, isBonus, resetHour = 15) {
  return `${isBonus ? "Bonus " : ""}${service} sudah di-upload hari ini. Maksimal 1 slot per layanan per hari Sky — upload berikutnya setelah reset ${String(resetHour).padStart(2, "0")}:00 WIB.`;
}

// Owner 21/12/2026: upload foto TIDAK lagi dibatasi per hari untuk CR, Other maupun In Rush —
// worker boleh mengisi beberapa slot sekaligus dalam satu hari (tetap tidak bisa melebihi
// total slot order). Batas 16/12 (slot terisi ≤ jumlah hari Sky berjalan) dimatikan lewat
// saklar ini; `behind` (tertinggal berapa hari) tetap dihitung untuk pengingat.
export const UPLOAD_DAY_CAP_ENABLED = false;
/** Batas slot terisi per layanan saat ini; null = tanpa batas harian. */
export function uploadCapFor(assignedAt, now = new Date(), resetHour = 15) {
  return UPLOAD_DAY_CAP_ENABLED ? elapsedSkyDays(assignedAt, now, resetHour) : null;
}

// ── Batas hari berjalan (susulan boleh) ──
/** Nomor hari Sky (hari berganti di jam reset WIB). */
export function skyDayIndex(t, resetHour = 15) {
  return Math.floor((new Date(t).getTime() + WIB_OFFSET_MS - resetHour * 3600e3) / 864e5);
}
/**
 * Jumlah hari Sky sejak order diterima worker (assigned_at), hari Sky saat diterima = hari ke-1
 * (berlaku untuk jadwal "before" maupun "after"). null bila assigned_at kosong (tanpa batas).
 */
export function elapsedSkyDays(assignedAt, now = new Date(), resetHour = 15) {
  if (!assignedAt || Number.isNaN(new Date(assignedAt).getTime())) return null;
  return Math.max(1, skyDayIndex(now, resetHour) - skyDayIndex(assignedAt, resetHour) + 1);
}
/** Slot terisi satu layanan (bonus terpisah) dari slotsForOrder. */
export function uploadedCount(slots, service, isBonus) {
  const list = isBonus ? slots?.bonusServices || [] : slots?.services || [];
  return list.find((x) => x.service === service)?.uploaded || 0;
}
/** Slot yang tertinggal (boleh disusul sekarang): maks per layanan dari min(total, cap) − terisi. */
export function uploadBehind(slots, cap) {
  if (cap == null || !slots) return 0;
  let m = 0;
  for (const x of [...(slots.services || []), ...(slots.bonusServices || [])]) m = Math.max(m, Math.min(x.total, cap) - x.uploaded);
  return Math.max(0, m);
}
export function dayCapMessage(service, isBonus, cap, resetHour = 15) {
  return `${isBonus ? "Bonus " : ""}${service} sudah ${cap} slot = jumlah hari Sky sejak order diterima (${cap} hari). Slot berikutnya bisa di-upload setelah reset ${String(resetHour).padStart(2, "0")}:00 WIB.`;
}
function slotUploadErrorBase({ order, slots, service, day, isBonus, others }) {
  const svc = String(service || "").trim();
  if (!svc || day == null || day === "") return "Data belum lengkap (layanan/hari).";
  if (String(day) === "Bonus") return "Slot bonus tidak didukung. Upload sesuai hari yang ada.";
  const d = Number(day);
  if (!Number.isInteger(d) || d < 1 || d > 999) return "Hari harus angka valid (1-999).";
  if (isBonus) {
    const gift = LG.parseGiftStringForSlots(giftLabel(order.promo_gifts), others).find((g) => g.name === svc);
    if (!gift) return `Bonus service '${svc}' tidak ditemukan di order ini.`;
    if (d > gift.totalSlots) return `Hari ${d} melebihi total slot bonus (${svc} max ${gift.totalSlots}).`;
    const bs = slots.bonusServices.find((b) => b.service === svc);
    if (bs && bs.slots.some((s) => String(s.day) === String(d))) return `Hari ${d} sudah ada untuk bonus ${svc}.`;
    if (bs && bs.uploaded >= gift.totalSlots) return `Bonus ${svc} sudah penuh (${bs.uploaded}/${gift.totalSlots}).`;
    return null;
  }
  const svcs = LG.parseServicesFromProduct(order.product_label || "", others);
  const total = svcs[svc] || 0;
  if (!total) return `Service '${svc}' tidak cocok dengan product order ini.`;
  const s = slots.services.find((x) => x.service === svc);
  const used = s ? s.uploaded : 0;
  if (d > total) return `Hari ${d} melebihi total slot (${svc} max ${total}).`;
  if (used >= total) return `Sudah penuh: ${svc} ${used}/${total} slot.`;
  if (s && s.slots.some((x) => String(x.day) === String(d))) return `Hari ${d} sudah ada untuk ${svc}.`;
  return null;
}

/** Segmen path Storage yang aman untuk nama layanan. */
export function serviceSegment(service, isBonus = false) {
  const slug = String(service || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "svc";
  return isBonus ? `bonus-${slug}` : slug;
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Path bukti: <order_id>/<service>/<day>-<uuid>.jpg */
export function proofPath(orderId, service, day, isBonus, uuid) {
  return `${orderId}/${serviceSegment(service, isBonus)}/${Number(day)}-${uuid}.jpg`;
}
export function proofPathValid(path, orderId, service, day, isBonus) {
  const m = String(path || "").match(/^([0-9a-f-]{36})\/([a-z0-9-]{1,80})\/(\d{1,3})-([0-9a-f-]{36})\.jpg$/i);
  if (!m) return false;
  return m[1].toLowerCase() === String(orderId).toLowerCase() && m[2] === serviceSegment(service, isBonus) && Number(m[3]) === Number(day) && UUID_RE.test(m[4]);
}

// ── Split / refund (port splitOrderJoki, adminForceRefund, requestRefund, approveRefund) ──
/** splitOrderJoki lama: rencana handover. rate = getOrderCost. */
export function splitPlan({ j, slots, rate, newWorkerId }) {
  if (!j.worker_id) return { ok: false, reason: "Belum ada worker. Pakai Reassign." };
  if (j.worker_id === newWorkerId) return { ok: false, reason: "Sudah dipegang worker ini." };
  if (!["running", "waiting"].includes(j.queue_status)) return { ok: false, reason: `Tidak bisa di-split — status ${j.queue_status}` };
  if (j.split_worker_id) return { ok: false, reason: "Sudah di-split. Tidak bisa di-split lagi." };
  const total = servicesTotal(slots);
  const done = servicesUploaded(slots);
  if (done <= 0) return { ok: false, reason: "Belum ada slot upload. Pakai Reassign." };
  if (done >= total) return { ok: false, reason: "Semua slot udah selesai. Tidak bisa di-split." };
  const remaining = total - done;
  return { ok: true, total, done, remaining, amount: Math.round((Number(rate) * remaining) / total) };
}
/** Handover resign untuk order yang dipegang sebagai SplitTo (migrateAllOrdersForResignJoki lama). */
export function resplitPlan({ slots, rate }) {
  const total = servicesTotal(slots);
  const done = servicesUploaded(slots);
  const remaining = Math.max(0, total - done);
  return { total, done, remaining, amount: total > 0 ? Math.round((Number(rate) * remaining) / total) : 0 };
}
/** Refund penuh admin (adminForceRefund / approveRefund / cancel paid): alasan tolak atau null. */
export function fullRefundBlock({ order, j, slots }) {
  if (!order?.paid_at) return "Order belum dibayar.";
  if (j.queue_status === "cancelled" || order.status === "cancelled") return "Order sudah dibatalkan.";
  if (j.queue_status === "done" || order.status === "done") return "Order sudah Completed, tidak bisa di-refund.";
  if (j.complaint === "refund" || order.refunded_at) return "Sudah di-refund.";
  const done = servicesUploaded(slots);
  if (done > 0) return `Tidak bisa refund — worker sudah mulai (${done} slot selesai).`;
  return null;
}
const INTL = new Set(["paypal", "wise", "legacy_paypal", "legacy_wise"]);
export const isInternational = (order) => INTL.has(String(order?.payment_method || "").toLowerCase());
// Aturan refund per metode bayar (owner 17/12/2026) ada di src/money.js: PayPal (order web)
// BISA refund — harga dasar, fee PayPal tidak kembali; Wise / legacy tetap tidak bisa.
export { refundMethodBlock, refundModeBlock } from "../money.js";
const payMethod = (order) => String(order?.payment_method || "").toLowerCase();
/** requestRefund lama (pembeli) + aturan toko: Wise tidak bisa refund (PayPal bisa); order PayPal lama → lewat admin. */
export function buyerRefundBlock({ order, j, slots }) {
  if (!order?.paid_at) return "This order is not paid.";
  if (j.queue_status === "done" || order.status === "done") return "Completed orders cannot be refunded.";
  if (j.queue_status === "cancelled" || ["cancelled", "expired", "refunded"].includes(order.status)) return "This order is already cancelled.";
  if (["wise", "legacy_wise"].includes(payMethod(order))) return "Wise payments are non-refundable.";
  if (payMethod(order) === "legacy_paypal") return "Refunds for this order are handled by admin. Please contact admin.";
  if (j.complaint && String(j.complaint).indexOf("refund") === 0) return "Refund already requested.";
  const done = servicesUploaded(slots);
  if (done > 0) return `Cannot refund — the worker already uploaded ${done} progress photo(s). Please contact admin.`;
  return null;
}

// ── Kontak / blacklist / notif ──
/** normalizeContact lama: buang "+" dan nol di depan. */
export const normalizeContact = (c) => String(c || "").replace(/^\+/, "").replace(/^0+/, "").trim();
/** _jokiTgMaskContact lama. */
export function maskContact(contact) {
  if (!contact) return "-";
  const s = String(contact).trim();
  if (!s) return "-";
  if (s.length <= 4) return s;
  const hasAt = s.charAt(0) === "@";
  const hasLetter = /[a-zA-Z]/.test(s.replace(/^\+/, ""));
  if (hasAt || hasLetter) {
    const nm = hasAt ? s.slice(1) : s;
    if (nm.length <= 4) return `@${nm}`;
    return `@${nm.slice(0, 3)}****${nm.slice(nm.length - 2)}`;
  }
  let clean = s.replace(/^\+/, "");
  if (clean.indexOf("08") === 0) clean = `62${clean.slice(1)}`;
  if (clean.length <= 5) return s;
  return `+${clean.slice(0, 2)}*****${clean.slice(clean.length - 3)}`;
}
/** Nama depan worker untuk pembeli. */
export const workerDisplayName = (n) => String(n || "").trim().split(/\s+/)[0] || null;

// ── Payroll ──
/** Sisa bayar satu bulan (markWorkerPaidForMonth lama). */
export const remainingToPay = (m) => Math.max(0, Math.round((m?.owed || 0) - (m?.paid || 0)));
/** Tanggal entri Payment bulan itu: hari terakhir 18:00 WIB (lama). */
export function monthPaymentDate(monthKey) {
  const [y, mo] = String(monthKey).split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return new Date(Date.UTC(y, mo - 1, last, 11, 0, 0));
}
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
export const monthPaymentNote = (monthKey) => {
  const [y, mo] = String(monthKey).split("-").map(Number);
  return `Payment for ${MONTH_NAMES[mo - 1]} ${y}`;
};
/** addFinanceEntry lama: tanggal entri dari target minggu (yyyy-mm-dd) / bulan (yyyy-mm) / sekarang. */
export function financeEntryDate({ month, week, now = new Date() }) {
  if (week && /^\d{4}-\d{2}-\d{2}$/.test(String(week))) {
    const [y, m, d] = String(week).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 5, 0, 0));
  }
  if (month && /^\d{4}-\d{2}$/.test(String(month))) {
    const [y, m] = String(month).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, 1, 5, 0, 0));
  }
  return new Date(now);
}
/** Total sisa semua bulan (markAllPaidForResignJoki / finalize lama). */
export const totalOutstanding = (months) => (months || []).reduce((a, m) => a + Math.max(0, (m.owed || 0) - (m.paid || 0)), 0);

// ── Tampilan ──
const TAG_RE = /\[(Instagram|WhatsApp|Telegram|Facebook|Discord|Twitter|TikTok|Email)\]\s*|Pay:\w+\s*|\[(RETURNING|REORDER|Sched|EX|SPLIT|RUSH|INRUSH|GIFT|VC)[^\]]*\]\s*/gi;
export const cleanNotes = (s) => String(s || "").replace(TAG_RE, "").trim();

// Catatan finance untuk panel WORKER: nama worker lain tidak boleh ikut (catatan split otomatis
// "… → Nama" / "← Nama", atau catatan ketikan admin yang menyebut nama). Disaring saat DIBACA
// supaya catatan lama yang sudah tersimpan ikut aman. Admin tetap membaca catatan asli.
const OTHER_WORKER_LABEL = "Worker lain";
const escRx = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function financeNoteForWorker(note, selfName, allNames = []) {
  if (note == null) return note;
  const self = String(selfName || "").trim().replace(/\s+/g, " ");
  const same = (a) => !!self && String(a).trim().replace(/\s+/g, " ").toLowerCase() === self.toLowerCase();
  let s = String(note);
  // 1) Ekor panah HANYA pada catatan split otomatis ("Split out …" / "Split in …", juga "Resign split-…"):
  //    di situ apa pun setelah → / ← adalah nama worker (termasuk worker yang sudah dihapus).
  //    Catatan ketikan admin seperti "Koreksi 10 → 12 slot" tidak disentuh (QC 17/12/2026).
  if (/^\s*(resign\s+)?split[\s-]+(out|in)\b/i.test(s)) {
    s = s.replace(/([→←])\s*(\S.*)$/u, (m, arrow, nm) => (same(nm) ? m : `${arrow} ${OTHER_WORKER_LABEL}`));
  }
  // 2) Nama yang dikenal, SATU kali jalan, terpanjang dulu, nama sendiri ikut di daftar:
  //    "Ana Maria" dicocokkan sebelum "Ana", jadi nama sendiri yang lebih pendek tidak
  //    melindungi nama orang lain yang lebih panjang. Spasi ganda di catatan ditoleransi.
  const names = [...new Set([self, ...(allNames || [])].map((n) => String(n || "").trim().replace(/\s+/g, " ")).filter((n) => n.length >= 2))].sort((a, b) => b.length - a.length);
  if (!names.length) return s;
  const alt = names.map((n) => escRx(n).replace(/ /g, "\\s+")).join("|");
  const rx = new RegExp(`(?<![\\p{L}\\p{N}])(?:${alt})(?![\\p{L}\\p{N}])`, "giu");
  return s.replace(rx, (m) => (same(m) ? m : OTHER_WORKER_LABEL));
}

/** Kartu order untuk panel worker — kolom whitelist (TANPA harga jual / voucher / kredensial). */
// Kontak untuk worker (sama dengan Heart workerContact): WA / handle utuh, email pembeli TIDAK
// pernah dikirim ke worker. Notif Telegram memakai kontak yang sama, lalu di-maskContact.
// Email DI MANA PUN dalam teks kontak ("wa 0812… / a@b.com", "a@b") → kontak itu tidak dipakai (QC 17/12/2026).
export const EMAIL_LIKE = /[^\s@]+@[^\s@]+/;
export function workerContact(j, order = {}) {
  for (const v of [j?.contact, order?.phone]) {
    const c = String(v || "").trim();
    if (c && !EMAIL_LIKE.test(c)) return c;
  }
  return null;
}
export function workerOrderView(j, order, { slots, isSplitHolder = false, workerNames = {}, payrollEarned = null, prevCode = null } = {}) {
  return {
    order_id: j.order_id,
    order_code: order?.order_code || null,
    legacy_record_id: j.legacy_record_id || null,
    customer_name: j.customer_name || null,
    // Kontak utuh (WA/IG) seperti sistem lama & panel Heart; email tidak pernah (keputusan owner 16/12).
    contact: workerContact(j, order),
    contact_type: j.contact_type || null,
    product_label: j.product_label,
    items: (j.items || []).map((i) => ({ service: i.service, category: i.category, qty: i.qty, days: i.days ?? null })),
    category: orderCategory(j),
    login_method: j.login_method,
    login_platform: j.login_platform || null,
    friend_code: j.login_method === "gandeng" ? j.friend_code || null : null,
    has_credentials: j.login_method === "login",
    schedule: j.schedule || "after",
    customer_note: j.customer_note || null,
    worker_note: j.worker_note || null,
    queue_status: j.queue_status,
    inrush: !!j.inrush,
    rush_bonus_idr: Number(j.rush_bonus_idr) || 0,
    promo_gifts: j.promo_gifts || [],
    is_reorder: !!j.reorder_of,
    reorder_code: j.reorder_of ? prevCode || null : null,
    is_split: !!j.split_worker_id,
    split_holder: isSplitHolder,
    worker: workerNames[j.worker_id] || null,
    split_worker: j.split_worker_id ? workerNames[j.split_worker_id] || null : null,
    assigned_at: j.assigned_at || null,
    completed_at: j.completed_at || null,
    created_at: j.created_at || null,
    rating: j.rating ?? null,
    feedback: j.feedback || null,
    payroll_earned: payrollEarned,
    slots: slots || null,
  };
}

/**
 * Penanda panel worker "perlu upload hari ini" (baru, bukan aturan lama): order berjalan yang
 * slotnya belum penuh dan belum ada foto sejak reset Sky terakhir. Jadwal "after" yang
 * di-assign SETELAH reset terakhir baru mulai hari Sky berikutnya → belum ditandai.
 */
export function dueToday({ j, slots, proofs, lastResetMs }) {
  const uploadedToday = (proofs || []).filter((p) => !p.deleted_at && new Date(p.uploaded_at).getTime() >= lastResetMs).length;
  const complete = slotProgress(slots).complete;
  const startsLater = (j.schedule || "after") === "after" && !!j.assigned_at && new Date(j.assigned_at).getTime() >= lastResetMs;
  return { uploaded_today: uploadedToday, due_today: j.queue_status === "running" && !complete && uploadedToday === 0 && !startsLater };
}

/** checkConsistency lama + cek tambahan model baru. Kembalikan daftar masalah per order. */
export function consistencyIssues(j, order, workersById = {}, now = new Date()) {
  const out = [];
  const w = j.worker_id ? workersById[j.worker_id] : null;
  if (j.queue_status === "running" && !j.worker_id) out.push("NO_WORKER");
  if (j.queue_status === "running" && !order?.paid_at) out.push("UNPAID_RUNNING");
  if (j.queue_status === "running" && w && w.status !== "active" && !(j.split_worker_id && workersById[j.split_worker_id]?.status === "active")) out.push(`WORKER_${String(w.status).toUpperCase()}`);
  if (j.queue_status === "done" && order && order.status !== "done") out.push(`DONE_BUT_ORDER_${order.status}`);
  if (j.queue_status === "running" && order && ["done", "cancelled", "expired", "refunded", "failed"].includes(order.status)) out.push(`RUNNING_BUT_ORDER_${order.status}`);
  if (j.queue_status === "waiting" && order?.paid_at && !order.refunded_at && ["paid", "fulfilling"].includes(order.status)) {
    const since = new Date(order.paid_at).getTime();
    if (now.getTime() - since > 2 * 3600e3) out.push("WAITING_NO_WORKER_2H");
  }
  return out;
}
