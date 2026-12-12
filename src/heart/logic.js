// ═══════════════════════════════════════════════════════════
// Heart (Sky) — logika murni (tanpa I/O), port dari Apps Script
// "HeartStore_Automation" (sistem lama). Semua fungsi deterministik
// supaya bisa dites tanpa DB. Satuan upah: Rp per 100 heart.
// ═══════════════════════════════════════════════════════════

export const WIB_OFFSET_MS = 7 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
export const ACTIVE_QUEUE = ["waiting", "running", "paused"]; // dihitung sebagai beban (lama: bukan Done/Completed/Expired)
export const PRODUCT_TYPES = ["instant", "special", "reguler", "event"];

// ── Hari Sky & reset ───────────────────────────────────────
// Lama: canSendRegulerNow(last) — reset pukul (srh-7) UTC; kirim boleh bila
// last < awal hari Sky sekarang. reset_hour_wib default 15 (owner).
export function skyDayStart(now = new Date(), resetHourWib = 15) {
  const t = now instanceof Date ? now.getTime() : Number(now);
  const wib = t + WIB_OFFSET_MS;
  const dayStartWib = Math.floor(wib / DAY_MS) * DAY_MS; // 00:00 WIB (dalam "waktu WIB")
  let reset = dayStartWib + resetHourWib * 3600 * 1000 - WIB_OFFSET_MS; // reset hari ini (UTC ms)
  if (t < reset) reset -= DAY_MS;
  return new Date(reset);
}

// sky_day = tanggal WIB dari (waktu − reset_hour). Contoh: 12/12 12:45 WIB → 2026-12-11.
export function skyDay(now = new Date(), resetHourWib = 15) {
  const t = now instanceof Date ? now.getTime() : Number(now);
  const d = new Date(t + WIB_OFFSET_MS - resetHourWib * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

export function canSendToday(lastDeliveryAt, now = new Date(), resetHourWib = 15) {
  if (!lastDeliveryAt) return true;
  return new Date(lastDeliveryAt).getTime() < skyDayStart(now, resetHourWib).getTime();
}

// ── Pricelist helpers ──────────────────────────────────────
// Lama: reguler daily = pricelist Daily, fallback qty<1200 ? 25 : 50; event daily default 50.
export function regulerDaily(qty, pricelistDaily) {
  const d = Number(pricelistDaily);
  if (Number.isFinite(d) && d > 0) return d;
  return Number(qty) < 1200 ? 25 : 50;
}
export function eventDaily(pricelistDaily) {
  const d = Number(pricelistDaily);
  return Number.isFinite(d) && d > 0 ? d : 50;
}
// Total heart yang dipakai untuk rate (lama: rateQty = qty; event = days × daily).
export function rateQty(productType, qty, eventDays, daily) {
  if (productType === "event") return Number(eventDays) * eventDaily(daily);
  return Number(qty);
}

// ── Snapshot upah (lama: orderRouter + _heartRateConfig) ──
// percentage: round(pct/100 × hargaIDR × 100 / rateQty) → Rp per 100 heart.
// per100: tarif worker per produk.
export function rateSnapshot({ mode = "percentage", pct = 70, priceIdr, rateQtyHeart, per100 }) {
  if (mode === "per100") return Number(per100) || 0;
  const p = Number(pct);
  const usePct = Number.isFinite(p) && p >= 0 && p <= 100 ? p : 70;
  const q = Number(rateQtyHeart);
  if (!q || q <= 0) return 0;
  return Math.round(((usePct / 100) * Number(priceIdr) * 100) / q);
}

// ── findWorker (port 1:1: round-robin di antara yang available) ──
// workers: [{id,name,status,limit_*,open_*}] urut sesuai sheet (sort_order).
// load: {workerId: jumlah order aktif tipe ini}. lastIndex: indeks terakhir (property lama).
// Lama TIDAK memeriksa work_status (banwave/holiday) — dipertahankan.
export function workerLimit(w, type) {
  if (type === "event") return Number(w.limit_reguler) || 0; // lama: event pakai regulerLimit
  return Number(w[`limit_${type}`]) || 0;
}
export function workerOpen(w, type) {
  const v = w[`open_${type}`];
  return v === undefined || v === null ? true : !!v;
}
export function availableWorkers(workers, type, load = {}) {
  return workers.filter(
    (w) => w.status === "active" && workerLimit(w, type) > 0 && workerOpen(w, type) && (load[w.id] || 0) < workerLimit(w, type),
  );
}
export function findWorker(workers, type, load = {}, lastIndex = -1) {
  const avail = availableWorkers(workers, type, load);
  if (!avail.length) return { worker: null, nextIndex: lastIndex };
  let last = Number.isInteger(lastIndex) ? lastIndex : -1;
  if (last < -1) last = -1;
  const next = (last + 1) % avail.length;
  return { worker: avail[next], nextIndex: next };
}

// ── Deadline, hari pause, penalti ──────────────────────────
// Lama (getWorkerPausedDays): interval status ≠ Running di dalam window, dibulatkan hari.
// statusLog: [{status, at}] urut waktu (semua riwayat worker).
export function pausedDays(statusLog, fromDate, toDate) {
  const from = new Date(fromDate).getTime();
  const to = new Date(toDate).getTime();
  if (!(to > from)) return 0;
  const log = [...(statusLog || [])].sort((a, b) => new Date(a.at) - new Date(b.at));
  let cur = "running";
  let curAt = -Infinity;
  let ms = 0;
  const add = (s, e) => {
    const a = Math.max(s, from);
    const b = Math.min(e, to);
    if (b > a) ms += b - a;
  };
  for (const e of log) {
    const t = new Date(e.at).getTime();
    if (cur !== "running") add(curAt, t);
    cur = String(e.status || "running").toLowerCase();
    curAt = t;
  }
  if (cur !== "running") add(curAt, to);
  return Math.round(ms / DAY_MS);
}

export function deadlineAt(startedAt, deadlineDays = 3, paused = 0) {
  return new Date(new Date(startedAt).getTime() + (Number(deadlineDays) + Number(paused || 0)) * DAY_MS);
}

// Lama (getPayrollMonthly): instant/special yang dikirim setelah deadline →
// effectiveRate = max(0, rate − penalti). Reguler/event tanpa penalti.
export function effectiveRate({ productType, rate, deliveredAt, startedAt, deadlineDays = 3, paused = 0, penaltyPer100 = 2000 }) {
  const r = Number(rate) || 0;
  if (productType !== "instant" && productType !== "special") return { rate: r, late: false };
  if (!startedAt) return { rate: r, late: false };
  const dl = deadlineAt(startedAt, deadlineDays, paused);
  if (new Date(deliveredAt).getTime() > dl.getTime()) return { rate: Math.max(0, r - Number(penaltyPer100)), late: true };
  return { rate: r, late: false };
}

export function wageFor(amount, ratePer100) {
  return Math.round(((Number(amount) * Number(ratePer100)) / 100) * 100) / 100;
}

// ── Payroll bulanan ────────────────────────────────────────
export function monthKeyWib(date) {
  const d = new Date(new Date(date).getTime() + WIB_OFFSET_MS);
  return d.toISOString().slice(0, 7);
}

// deliveries: [{order_id, delivered_at, amount, wage_idr, status, product_type, order_qty, order_source}]
// adjustments: [{month:'YYYY-MM-01'|'YYYY-MM', kind, amount_idr}]
// Port: skip order migrated; batasi kumulatif per order ≤ qty; total = delivery + bonus − deduction;
// paid = payment + withdraw; balance = total − paid.
export function payrollMonthly(deliveries, adjustments = []) {
  const months = {};
  const m = (k) =>
    (months[k] ||= { monthKey: k, instant: 0, special: 0, reguler: 0, event: 0, delivery: 0, late_count: 0, bonus: 0, deduction: 0, payment: 0, withdraw: 0 });
  const cum = {};
  const rows = [...deliveries].sort((a, b) => new Date(a.delivered_at) - new Date(b.delivered_at) || (a.id || 0) - (b.id || 0));
  for (const d of rows) {
    if (d.order_source === "migrated") continue;
    const k = monthKeyWib(d.delivered_at);
    let wage = Number(d.wage_idr) || 0;
    const amt = Number(d.amount) || 0;
    if (d.status === "sent" && d.order_qty != null) {
      const before = cum[d.order_id] || 0;
      const room = Math.max(0, Number(d.order_qty) - before);
      if (amt > room) wage = amt > 0 ? (wage * room) / amt : 0;
      cum[d.order_id] = before + amt;
    } else if (d.status === "adjust") {
      cum[d.order_id] = (cum[d.order_id] || 0) + amt;
    }
    const row = m(k);
    row[d.product_type] = (row[d.product_type] || 0) + wage;
    row.delivery += wage;
    if (d.late) row.late_count += 1;
  }
  for (const a of adjustments) {
    const k = String(a.month).slice(0, 7);
    const row = m(k);
    if (row[a.kind] !== undefined) row[a.kind] += Math.abs(Number(a.amount_idr) || 0);
  }
  return Object.values(months)
    .sort((a, b) => (a.monthKey < b.monthKey ? 1 : -1))
    .map((r) => {
      const total = Math.round(r.delivery + r.bonus - r.deduction);
      const paid = Math.round(r.payment + r.withdraw);
      const balance = total - paid;
      const state = paid <= 0 ? (total > 0 ? "unpaid" : "full") : balance <= 0 ? "full" : "partial";
      return { ...r, delivery: Math.round(r.delivery), total, paid, balance, state };
    });
}

// Port markWorkerPaid: sisa = max(0, round(owed − paid)).
export function remainingToPay(monthRow) {
  if (!monthRow) return 0;
  return Math.max(0, Math.round(monthRow.total - monthRow.paid));
}
// Port finalizeResignWorker: total utang = Σ saldo positif per bulan.
export function totalOwed(months) {
  return months.reduce((s, r) => s + (r.balance > 0 ? r.balance : 0), 0);
}

// ── Refund ─────────────────────────────────────────────────
// Lama: refund penuh hanya bila belum ada worker (instant/special) / bot belum
// di-add (reguler/event) / belum ada yang terkirim.
export function canFullRefund(h) {
  if (Number(h.sent) > 0) return { ok: false, reason: "Sudah ada heart terkirim — pakai refund parsial." };
  if ((h.product_type === "instant" || h.product_type === "special") && h.worker_id) return { ok: false, reason: "Sudah ada worker — reassign/cancel dulu." };
  if ((h.product_type === "reguler" || h.product_type === "event") && h.bot_added) return { ok: false, reason: "Bot sudah di-add worker." };
  if (h.complaint === "refund") return { ok: false, reason: "Sudah direfund." };
  return { ok: true };
}

// Refund parsial per heart. Format lama: PARTIAL_REFUND:<h>h=Rp<idr>, qty & harga dikurangi
// (origQty = h + qty). Nilai = round(h / qtyAwal × harga). h ≤ sisa (qty − sent).
export function partialRefund({ qty, sent, priceIdr, heart, refundedHeart = 0, refundedIdr = 0 }) {
  const h = Math.floor(Number(heart));
  const remaining = Number(qty) - Number(sent);
  if (!(h > 0)) return { ok: false, reason: "Jumlah heart tidak valid." };
  if (h > remaining) return { ok: false, reason: `Maks ${remaining} heart (sisa belum terkirim).` };
  const origQty = Number(qty) + Number(refundedHeart);
  const idr = Math.round((h / origQty) * Number(priceIdr));
  const newQty = Number(qty) - h;
  const totalHeart = Number(refundedHeart) + h;
  const totalIdr = Number(refundedIdr) + idr;
  return {
    ok: true,
    heart: h,
    idr,
    newQty,
    refundHeart: totalHeart,
    refundIdr: totalIdr,
    complaint: `partial:${totalHeart}h=${totalIdr}`,
    done: Number(sent) >= newQty,
  };
}

// ── Split (addendum #1) ────────────────────────────────────
// Lama splitOrder: myDone = sent − Σ offset split sebelumnya (harus > 0, kalau 0 → Reassign),
// remaining = qty − sent > 0. Di DB: kiriman worker lama dihitung dari heart_deliveries.
export function splitPlan({ qty, sent, currentWorkerDelivered }) {
  const myDone = Number(currentWorkerDelivered) || 0;
  const remaining = Number(qty) - Number(sent);
  if (myDone <= 0) return { ok: false, reason: "Worker ini belum mengirim apa pun — pakai Reassign." };
  if (remaining <= 0) return { ok: false, reason: "Tidak ada sisa untuk dipindah." };
  return { ok: true, myDone, remaining };
}

// Reassign/split: field queue yang berubah (lama reassignWorker / splitOrder).
export function reassignPatch(h, newWorkerId, now = new Date(), { split = false } = {}) {
  const p = { worker_id: newWorkerId };
  if (h.queue_status === "expired") p.queue_status = "running";
  if (!split) {
    if (h.product_type === "instant" || h.product_type === "special") p.assigned_at = new Date(now).toISOString();
    else {
      p.bot_added = false;
      p.bot_added_at = null;
      p.bot_number = null;
    }
  }
  return p;
}

// ── Bot reguler (markBotAdded) ─────────────────────────────
// Port PERSIS _countBots: bila ada rentang "a-b", jumlah slot = jumlah rentang
// (satu rentang = satu bot, mis. "1-25" = bot berisi 25 teman); selain itu jumlah angka.
export function countBots(s) {
  if (!s) return 0;
  const str = String(s);
  const ranges = str.match(/\d+\s*-\s*\d+/g);
  if (ranges && ranges.length) return ranges.length;
  const nums = str.match(/\d+/g);
  return nums ? nums.length : 0;
}
// Port _maxRegulerBots: max(1, round(daily/25)).
export function maxRegulerBots(daily) {
  return Math.max(1, Math.round((Number(daily) || 25) / 25));
}

// ── Konsistensi (checkConsistency) ─────────────────────────
export function consistencyIssues(h, deliveredSum, workerStatus) {
  const out = [];
  if (h.sent > h.qty) out.push("sent > qty");
  if (deliveredSum != null && deliveredSum !== h.sent) out.push(`Σdeliveries ${deliveredSum} ≠ sent ${h.sent}`);
  if (h.queue_status === "done" && h.sent < h.qty) out.push("done tapi sent < qty");
  if (h.queue_status !== "done" && h.queue_status !== "cancelled" && h.qty > 0 && h.sent >= h.qty) out.push("sent = qty tapi belum done");
  if (["running", "paused", "expired"].includes(h.queue_status) && !h.worker_id) out.push("running tanpa worker");
  if (h.worker_id && workerStatus && workerStatus !== "active" && ["running", "paused", "expired"].includes(h.queue_status)) out.push(`worker ${workerStatus}`);
  return out;
}

// Normalisasi kontak (lama: _normContact) — angka WA 08xx → 628xx, lainnya lowercase tanpa spasi/@.
export function normContact(c) {
  let s = String(c || "").trim().toLowerCase();
  const digits = s.replace(/[^0-9]/g, "");
  if (digits.length >= 8 && /^[+0-9\s\-()]+$/.test(s)) {
    if (digits.startsWith("0")) return "62" + digits.slice(1);
    return digits;
  }
  return s.replace(/^@/, "").replace(/\s+/g, "");
}

// Pre-order: lepas bila event_start ≤ now.
export function isPreorderDue(h, now = new Date()) {
  return h.queue_status === "preorder" && (!h.event_start || new Date(h.event_start).getTime() <= new Date(now).getTime());
}
