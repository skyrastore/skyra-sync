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
// Port updateDailyLimit (lama, khusus Reguler): bilangan bulat 1..100 dan
// ≤ paket pricelist (_pricelistDaily(qty); fallback qty<1200 → 25, lainnya 50).
export function validateDailyLimit(input, qty, pricelistDaily) {
  const raw = String(input ?? "").trim();
  const n = Number(raw);
  if (!raw || !Number.isInteger(n) || n < 1 || n > 100) return { ok: false, error: "Daily must be 1-100." };
  const max = regulerDaily(qty, pricelistDaily);
  if (n > max) return { ok: false, error: `❌ Max ${max}/day untuk qty ${qty} (paket ${max}/hari). Input kamu: ${n}/day.` };
  return { ok: true, daily: n, max };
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

// deliveries: [{id, order_id, delivered_at, amount, wage_idr, status, source, product_type,
//   order_qty, order_source, late}]
// adjustments: [{month:'YYYY-MM-01'|'YYYY-MM', kind, amount_idr}]
// - Baris source='migrated': wage_idr sudah final (dihitung legacyWageRows persis payroll lama)
//   → dijumlah apa adanya; jumlahnya tetap menambah kumulatif per order.
// - Baris live: order lama bertipe Migrated tidak dibayar (seperti lama); sent/bonus/legacy
//   dibatasi kumulatif ≤ qty order; adjust (negatif) mengurangi.
// total = delivery + bonus − deduction; paid = payment + withdraw; balance = total − paid.
// Rate (Rp/100 heart) untuk kiriman LIVE baru: order lama bertipe Migrated (heart_orders.source
// = 'migrated') tidak dibayar → 0, supaya wage_idr tersimpan = yang dibayar payrollMonthly
// (my_history, my_payroll_detail, statistik owner semua membaca angka yang sama).
export function deliveryRateFor(h, rate) {
  return h?.source === "migrated" ? 0 : Number(rate) || 0;
}

// Upah efektif per baris kiriman (aturan payroll, satu sumber untuk payrollMonthly,
// my_payroll_detail & my_history). Mengembalikan baris terurut + wage_eff + counted:
// counted=false = baris tidak dibayar (kiriman live pada order lama bertipe Migrated).
export function applyPayrollRules(deliveries) {
  const cum = {};
  const rows = [...deliveries].sort((a, b) => new Date(a.delivered_at) - new Date(b.delivered_at) || (a.id || 0) - (b.id || 0));
  const out = [];
  for (const d of rows) {
    let wage = Number(d.wage_idr) || 0;
    const amt = Number(d.amount) || 0;
    if (d.source === "migrated") {
      cum[d.order_id] = (cum[d.order_id] || 0) + amt;
    } else {
      if (d.order_source === "migrated") {
        out.push({ ...d, wage_eff: 0, counted: false });
        continue;
      }
      if (d.status === "adjust") {
        cum[d.order_id] = (cum[d.order_id] || 0) + amt;
      } else if (d.order_qty != null) {
        const before = cum[d.order_id] || 0;
        const room = Math.max(0, Number(d.order_qty) - before);
        if (amt > room) wage = amt > 0 ? (wage * room) / amt : 0;
        cum[d.order_id] = before + amt;
      }
    }
    out.push({ ...d, wage_eff: wage, counted: true });
  }
  return out;
}

// Telat dihitung per KIRIMAN: baris koreksi (status 'adjust') menyalin kolom late dari
// kiriman yang dikoreksi (RPC heart_adjust_delivery) → tidak dihitung lagi. Rupiah tidak berubah.
export function isLateDelivery(d) {
  return !!d?.late && d.status !== "adjust";
}

export function payrollMonthly(deliveries, adjustments = []) {
  const months = {};
  const m = (k) =>
    (months[k] ||= { monthKey: k, instant: 0, special: 0, reguler: 0, event: 0, delivery: 0, late_count: 0, bonus: 0, deduction: 0, payment: 0, withdraw: 0 });
  for (const d of applyPayrollRules(deliveries)) {
    if (!d.counted) continue;
    const k = monthKeyWib(d.delivered_at);
    const wage = d.wage_eff;
    const row = m(k);
    row[d.product_type] = (row[d.product_type] || 0) + wage;
    row.delivery += wage;
    if (isLateDelivery(d)) row.late_count += 1;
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
      // Port: full bila total>0 & paid≥total; partial bila paid>0; selain itu unpaid.
      const state = total > 0 && paid >= total ? "full" : paid > 0 ? "partial" : "unpaid";
      return { ...r, delivery: Math.round(r.delivery), total, paid, balance, state };
    });
}

// Port markWorkerPaid: sisa = max(0, round(owed − paid)).
export function remainingToPay(monthRow) {
  if (!monthRow) return 0;
  return Math.max(0, Math.round(monthRow.total - monthRow.paid));
}
// Total utang ke worker = Σ saldo SEMUA bulan (bulan minus — mis. potongan koreksi yang
// dibawa ke bulan berjalan karena bulan asalnya sudah dibayar — ikut mengurangi), min 0.
// (Dulu: Σ saldo positif saja → saldo minus hilang diam-diam saat resign.)
export function totalOwed(months) {
  return Math.max(0, Math.round(months.reduce((s, r) => s + (Number(r.balance) || 0), 0)));
}

// Pembayaran akhir resign per bulan: saldo minus dipakai menutup saldo positif (bulan
// tertua dulu) supaya Σ pembayaran = totalOwed. Juga mengembalikan sisa minus yang tidak
// tertutup (worker kelebihan dibayar) agar bisa dilaporkan, bukan dibuang diam-diam.
export function resignSettlement(months) {
  const sorted = [...months].sort((a, b) => (a.monthKey < b.monthKey ? -1 : 1));
  let debt = sorted.reduce((s, r) => s + (r.balance < 0 ? -Math.round(r.balance) : 0), 0);
  const offsetFrom = sorted.filter((r) => r.balance < 0).map((r) => ({ month: r.monthKey, balance: Math.round(r.balance) }));
  const balances = [];
  for (const r of sorted) {
    if (!(r.balance > 0)) continue;
    let b = Math.round(r.balance);
    const take = Math.min(b, debt);
    b -= take;
    debt -= take;
    if (b > 0) balances.push({ month: `${r.monthKey}-01`, balance: b });
  }
  return { balances, total: balances.reduce((s, x) => s + x.balance, 0), negative_months: offsetFrom, uncovered: debt };
}

// ── Refund ─────────────────────────────────────────────────
// Keputusan owner 12/12 (DESIGN.md ADDENDUM #11): TIDAK ADA refund parsial.
// Refund hanya PENUH dan hanya bila order belum diproses sama sekali:
// belum punya worker (semua jenis produk) & belum ada heart terkirim.
export function canFullRefund(h) {
  if (h.complaint === "refund") return { ok: false, reason: "Sudah direfund." };
  if (Number(h.sent) > 0) return { ok: false, reason: "Sudah ada heart terkirim — tidak bisa direfund (tidak ada refund parsial)." };
  if (h.worker_id) return { ok: false, reason: "Order sudah punya worker — tidak bisa direfund." };
  if (["done", "cancelled"].includes(h.queue_status)) return { ok: false, reason: `Status ${h.queue_status} — tidak bisa direfund.` };
  return { ok: true };
}

// Metode bayar internasional. Aturan refund (owner 17/12/2026) ada di src/money.js:
// PayPal (order web) BISA refund — harga dasar, fee PayPal tidak kembali, tanpa potongan;
// Wise / legacy_wise / legacy_paypal tetap tidak bisa lewat sistem.
export { refundMethodBlock, refundModeBlock } from "../money.js";
const INTL_METHODS = new Set(["paypal", "wise", "legacy_paypal", "legacy_wise"]);
export const isInternationalPayment = (order) => INTL_METHODS.has(String(order?.payment_method || "").toLowerCase());

// Status antrean yang boleh direfund penuh (belum diproses).
export const REFUNDABLE_QUEUE = ["waiting", "preorder", "expired"];

// Nominal barang yang benar-benar dibayar pembeli: total setelah voucher/diskon
// reorder, TANPA kode unik QRIS GoPay dan tanpa biaya admin channel.
export function paidBaseIdr(order) {
  if (!order) return 0;
  const total = Number(order.total_idr ?? 0);
  const unique = Number(order.payment_meta?.unique_code_idr ?? 0) || 0;
  const fee = Number(order.admin_fee_idr ?? 0) || 0;
  const base = total - unique - fee;
  if (base > 0) return base;
  return Number(order.subtotal_idr ?? order.product_price_idr ?? 0) || 0;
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
// Instant/special: jam deadline & penalti telat MULAI ULANG untuk worker baru, juga saat
// split (keputusan owner 14/12/2026 — sama seperti reassign biasa). Kiriman worker lama
// yang sudah tercatat tetap memakai penilaian telat/penalti saat dikirim (rate_snap/late
// tersimpan per baris heart_deliveries). Reguler/event: bot di-reset hanya saat reassign.
export function reassignPatch(h, newWorkerId, now = new Date(), { split = false } = {}) {
  const p = { worker_id: newWorkerId };
  if (h.queue_status === "expired") p.queue_status = "running";
  if (h.product_type === "instant" || h.product_type === "special") p.assigned_at = new Date(now).toISOString();
  else if (!split) {
    p.bot_added = false;
    p.bot_added_at = null;
    p.bot_number = null;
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

// Port PERSIS normalizeContact lama: lowercase+trim; diawali '@' → apa adanya (IG);
// selain itu buang spasi/-/+, buang prefiks 62 lalu 0 di depan ("0812…" & "62812…" → "812…").
export function normContact(c) {
  let s = String(c || "").trim().toLowerCase();
  if (s.charAt(0) === "@") return s;
  s = s.replace(/[\s\-+]/g, "");
  s = s.replace(/^62/, "").replace(/^0+/, "");
  return s;
}

// Pre-order: lepas bila event_start ≤ now.
export function isPreorderDue(h, now = new Date()) {
  return h.queue_status === "preorder" && (!h.event_start || new Date(h.event_start).getTime() <= new Date(now).getTime());
}

// ═══ MIGRASI DATA LAMA (lossless) ══════════════════════════
const PRODUCT_FROM_LABEL = { "heart instant": "instant", "heart special": "special", "heart reguler": "reguler", "heart event": "event" };
export function productFromLabel(label) {
  return PRODUCT_FROM_LABEL[String(label || "").trim().toLowerCase()] || null;
}

// Klasifikasi baris DeliveryLogs_MASTER → heart_deliveries (dibayar seperti lama) atau
// heart_legacy_logs (tidak dibayar, disimpan mentah). Aturan getPayrollMonthly lama:
// lewati record SYSTEM, status mengandung "Adjustment", status diawali "Note: ".
export function classifyLegacyLog({ record, product, status, amount }) {
  const st = String(status || "");
  const pt = productFromLabel(product);
  const kindOf = () => {
    if (record === "SYSTEM") return /Worker Status/i.test(String(product)) ? "worker_status" : /banwave/i.test(st + product) ? "banwave" : "system";
    if (/Adjustment/i.test(st)) return "adjustment";
    if (/^Note: /.test(st)) return "note";
    if (/Pause Toggle/i.test(String(product)) || /^(Paused|Resumed)/i.test(st)) return "pause_toggle";
    if (/^Auto-Reassign/i.test(st) || /Auto-?reassign/i.test(String(product))) return "auto_reassign";
    if (/^Reassigned/i.test(st)) return "reassign";
    if (/^Split/i.test(st) || /Split/i.test(String(product))) return "split";
    if (/refund/i.test(st)) return "refund";
    if (/banwave/i.test(st)) return "banwave";
    if (/^Bot Added/i.test(st) || /^Bot: /i.test(st)) return "bot_added";
    if (/^Resign/i.test(st)) return "resign";
    return "other";
  };
  if (record === "SYSTEM" || /Adjustment/.test(st) || /^Note: /.test(st) || !pt) return { table: "legacy_log", kind: kindOf() };
  if (/^Partial Received/i.test(st)) return { table: "delivery", status: "sent", kind: "partial_received" };
  if (/^Delivered/i.test(st)) return { table: "delivery", status: "sent", kind: "delivered" };
  if (/^Bonus/i.test(st)) return { table: "delivery", status: "bonus", kind: "bonus" };
  // Baris ber-produk heart lain (mis. "Migrated - day 3", "Reassigned…" amount 0): lama ikut
  // payroll bila amount > 0; disimpan sebagai delivery 'legacy' (amount 0 → legacy log).
  if (Number(amount) > 0) return { table: "delivery", status: "legacy", kind: "legacy" };
  return { table: "legacy_log", kind: kindOf() };
}

// Upah per baris log lama — PERSIS getPayrollMonthly: wage = amount × (Rate di log bila > 0,
// else WorkerRates[worker][produk]) / 100, penalti telat instant/special (deadline dari
// start queue / waktu order + hari pause), kumulatif per order dibatasi qty (event: hari×daily),
// order bertipe Migrated & baris Adjustment/Note/SYSTEM tidak dibayar.
// logs: urutan sheet [{worker, record, product(instant|special|reguler|event|other), amount, rate, time, status}]
// orders: {record: {qty (heart total), migrated, startedAt, orderTime}}
// rates: {worker: {instant, special, reguler}}; statusLog: {worker: [{status, at}]}
export function legacyWageRows(worker, logs, { orders = {}, rates = {}, statusLog = {}, instantDays = 3, specialDays = 3, penaltyPer100 = 2000 } = {}) {
  const out = [];
  const sent = {};
  const wr = rates[worker] || {};
  logs.forEach((l, idx) => {
    if (l.worker !== worker || !l.record || l.record === "SYSTEM") return;
    const st = String(l.status || "");
    if (st.indexOf("Adjustment") >= 0 || st.indexOf("Note: ") === 0) return;
    const o = orders[l.record] || {};
    if (o.migrated) return;
    if (!l.time) return;
    let am = Number(l.amount) || 0;
    const snap = Number(l.rate) || 0;
    const rt = snap > 0 ? snap : Number(wr[l.product]) || 0;
    sent[l.record] ||= 0;
    const maxQ = Number(o.qty) || 99999;
    if (sent[l.record] >= maxQ) return;
    if (sent[l.record] + am > maxQ) am = maxQ - sent[l.record];
    sent[l.record] += am;
    let eff = rt;
    let late = false;
    if (l.product === "instant" || l.product === "special") {
      const started = o.startedAt || o.orderTime;
      if (started) {
        const p = pausedDays(statusLog[worker] || [], started, l.time);
        const dl = deadlineAt(started, l.product === "instant" ? instantDays : specialDays, p);
        if (new Date(l.time).getTime() > dl.getTime()) {
          eff = Math.max(0, rt - penaltyPer100);
          late = true;
        }
      }
    }
    const paid = ["instant", "special", "reguler", "event"].includes(l.product);
    out.push({ idx, record: l.record, product: l.product, amount: am, rate: eff, late, wage: paid ? (am / 100) * eff : 0, monthKey: monthKeyWib(l.time) });
  });
  return out;
}

// Payroll bulanan lama dari baris legacyWageRows + WorkerFinance.
export function legacyPayrollMonthly(wageRows, finance = []) {
  const months = {};
  const m = (k) => (months[k] ||= { monthKey: k, delivery: 0, bonus: 0, deduction: 0, payment: 0, withdraw: 0 });
  for (const r of wageRows) m(r.monthKey).delivery += r.wage;
  for (const f of finance) {
    const row = m(String(f.month).slice(0, 7));
    if (row[f.kind] !== undefined) row[f.kind] += Math.abs(Number(f.amount_idr) || 0);
  }
  return Object.fromEntries(
    Object.values(months).map((r) => {
      const total = r.delivery + r.bonus - r.deduction;
      const paid = r.payment + r.withdraw;
      return [r.monthKey, { ...r, total, paid, balance: total - paid }];
    }),
  );
}

// Tag di kolom Notes MASTER_ORDERS → kolom heart_orders (Notes mentah tetap di legacy_raw).
export function parseLegacyNotes(notes) {
  const s = String(notes || "");
  const pay = s.match(/Pay:(\w+)/);
  const ch = s.match(/\[(Instagram|WhatsApp|Telegram|Facebook|Discord|Twitter|TikTok|Email)\]/i);
  const ret = s.match(/\[RETURNING\s*-?([\d.]+)%\]/i);
  const reorder = s.match(/\[REORDER:([^\]]+)\]/);
  const pre = s.match(/\[PRE:([^\]]+)\]/);
  const end = s.match(/\[END:([^\]]+)\]/);
  const splits = [...s.matchAll(/\[SPLIT:([^:\]]+):(\d+)\]/g)].map((x) => ({ from: x[1], my_done: Number(x[2]) }));
  const clean = s
    .replace(/\[(Instagram|WhatsApp|Telegram|Facebook|Discord|Twitter|TikTok|Email)\]\s*/gi, "")
    .replace(/Pay:\w+\s*/g, "")
    .replace(/\[(RETURNING|REORDER|SPLIT|PRE|END|SUB|Sched|EX|Bot|VC)[^\]]*\]\s*/g, "")
    .replace(/\[Migrated\]\s*/g, "")
    .trim();
  return {
    payment_method_legacy: pay ? pay[1] : null,
    channel_tag: ch ? ch[1] : null,
    returning_discount_pct: ret ? Number(ret[1]) : null,
    reorder_record: reorder ? reorder[1] : null,
    preorder_at: pre ? pre[1] : null,
    event_end: end ? end[1] : null,
    split_history: splits,
    customer_note: clean || null,
  };
}

// Baris sheet Workers → heart_workers. Kolom: Worker Name, Instant/Special/Reguler Limit,
// Instant/Special/Reguler (Open/Close), Status, Telegram Chat ID, Event Status.
// open_event dari "Event Status" (kosong = Open, default lama). tg_chat_id TIDAK dipetakan di
// sini (disalin skrip migrasi langsung ke DB, tidak dicetak).
const isOpen = (v) => String(v ?? "").trim() === "" || String(v).trim().toLowerCase() === "open";
export function mapLegacyWorker(r) {
  const st = String(r.status || "").trim().toLowerCase();
  return {
    name: String(r.name || "").trim(),
    limit_instant: Number(r.instantLimit) || 0,
    limit_special: Number(r.specialLimit) || 0,
    limit_reguler: Number(r.regulerLimit) || 0,
    open_instant: isOpen(r.instant),
    open_special: isOpen(r.special),
    open_reguler: isOpen(r.reguler),
    open_event: isOpen(r.eventStatus),
    status: st === "active" ? "active" : st === "resigning" ? "resigning" : "resigned",
  };
}

// autoCancelUnpaidOrders: DITUNDA (menunggu keputusan owner). Konfigurasi disiapkan:
// env HEART_UNPAID_CANCEL_MIN (menit). Kosong/0 = nonaktif (expirer web utama yang berlaku).
// Sistem lama: 24 jam (1440 menit).
export const LEGACY_UNPAID_CANCEL_MIN = 1440;
export function unpaidCancelMinutes(env = process.env) {
  const n = Number(env.HEART_UNPAID_CANCEL_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

// ── Friend code (Perbaikan QC Tahap A) ──────────────────────
// Sama dengan lib/heart.ts di web: 12 alfanumerik dengan/tanpa strip/spasi
// → "XXXX-XXXX-XXXX"; "already friends"/"sudah berteman" → ALREADY_FRIENDS;
// kosong/"-" → ""; lainnya → null (tidak valid).
export const ALREADY_FRIENDS = "ALREADY_FRIENDS";
const FC_ALREADY_RE = /^(already\s*friends?|sudah\s*berteman|udah\s*temenan|sudah\s*temenan|udah\s*berteman)$/i;
export function normFriendCode(s) {
  const raw = String(s ?? "").trim();
  if (/^[-–—.\s]*$/.test(raw)) return "";
  if (FC_ALREADY_RE.test(raw) || raw === ALREADY_FRIENDS) return ALREADY_FRIENDS;
  const c = raw.toUpperCase().replace(/[\s\-_.]+/g, "");
  if (!/^[A-Z0-9]{12}$/.test(c)) return null;
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}`;
}
/** Validasi isian friend code (edit admin). Special: ≥1 kode valid, sisanya boleh kosong.
 *  Non-special: 1 kode valid atau ALREADY_FRIENDS. → {ok, codes} | {ok:false, error} */
export function checkFriendCodes(values, special) {
  const norm = (values || []).map(normFriendCode);
  if (norm.some((v) => v === null)) return { ok: false, error: "Friend code harus 12 huruf/angka (XXXX-XXXX-XXXX)." };
  const codes = norm.filter((v) => v && v !== ALREADY_FRIENDS);
  const already = norm.includes(ALREADY_FRIENDS);
  if (new Set(codes).size !== codes.length) return { ok: false, error: "Friend code tidak boleh sama." };
  if (special) {
    if (codes.length < 1) return { ok: false, error: "Special butuh minimal 1 friend code valid." };
    if (codes.length > 3) return { ok: false, error: "Special maksimal 3 friend code." };
  } else if (codes.length + (already ? 1 : 0) !== 1) {
    return { ok: false, error: "Isi 1 friend code atau 'already friends'." };
  }
  return { ok: true, codes: already ? [...codes, ALREADY_FRIENDS] : codes };
}

// ── Tampilan panel worker (Tahap B) ────────────────────────
// Whitelist kolom yang BOLEH dilihat worker. Tidak ada harga jual, total,
// voucher, fee, laba, upah snapshot order, atau data worker lain.
export const WORKER_QUEUE_STATUSES = ["preorder", "running", "paused", "expired"];
// Catatan worker ke pembeli hanya boleh diubah selama order masih berjalan.
export const WORKER_NOTE_STATUSES = ["waiting", "preorder", "running", "paused", "expired"];
// Email DI MANA PUN dalam teks kontak ("wa 0812… / a@b.com", "a@b") → kontak itu tidak dipakai (QC 17/12/2026).
export const EMAIL_LIKE = /[^\s@]+@[^\s@]+/;
// Kontak untuk worker: WA/handle saja. Email pembeli tidak pernah dikirim ke worker.
export function workerContact(h, order = {}) {
  for (const v of [h?.contact, order?.phone]) {
    const c = String(v || "").trim();
    if (c && !EMAIL_LIKE.test(c)) return c;
  }
  return null;
}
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
export function nextResetAt(now = new Date(), resetHourWib = 15) {
  return new Date(skyDayStart(now, resetHourWib).getTime() + DAY_MS);
}
// Tugas hari ini:
//   instant/special running → kirim (sisa)
//   reguler/event running + bot sudah add + belum kirim hari Sky ini → kirim harian
//   reguler/event running + bot belum add → add bot dulu
export function workerTask(h, now = new Date(), resetHourWib = 15) {
  const left = Math.max(0, (Number(h.qty) || 0) - (Number(h.sent) || 0));
  if (left <= 0) return null;
  if (h.queue_status !== "running" && !(h.queue_status === "expired" && (h.product_type === "instant" || h.product_type === "special"))) return null;
  if (h.product_type === "instant" || h.product_type === "special") return { kind: "send", amount: left };
  if (!h.bot_added) return { kind: "add_bot", amount: 0 };
  if (!canSendToday(h.last_delivery_at, now, resetHourWib)) return null;
  const amount = Math.min(Number(h.daily_limit) || 0, left);
  return amount > 0 ? { kind: "send_today", amount } : null;
}
// Order dijeda milik worker (banner "Order dijeda" di panel): tidak pernah jadi tugas dan
// TIDAK dilanjutkan otomatis saat status kerja kembali Running — worker melanjutkan sendiri.
export function pausedOrders(rows) {
  return (rows || []).filter((h) => h.queue_status === "paused");
}
// Banwave mem-pause order Reguler hanya saat MASUK banwave (bukan saat mengubah catatan
// status ketika sudah banwave).
export function entersBanwave(prev, next) {
  return next === "banwave" && prev !== "banwave";
}
// Info split untuk worker (tanpa nama worker lain): order ini lanjutan split + sisa saat split.
export function workerSplitInfo(h) {
  const hist = Array.isArray(h?.split_history) ? h.split_history : [];
  if (!hist.length) return { is_split: false, split_holder: false, split_remaining: null };
  const last = hist[hist.length - 1] || {};
  // Entri lama (migrasi) tanpa to_id: pemegang sekarang = lanjutan split.
  const holder = !last.to_id || last.to_id === h.worker_id;
  return { is_split: true, split_holder: holder, split_remaining: holder && last.remaining != null ? Number(last.remaining) || 0 : null };
}
export function workerOrderView(h, order = {}, now = new Date(), resetHourWib = 15, { prevCode = null } = {}) {
  const left = Math.max(0, (Number(h.qty) || 0) - (Number(h.sent) || 0));
  return {
    order_id: h.order_id,
    order_code: order.order_code || String(h.order_id || "").slice(0, 8).toUpperCase(),
    legacy_record_id: h.legacy_record_id || null,
    product_type: h.product_type,
    queue_status: h.queue_status,
    qty: Number(h.qty) || 0,
    sent: Number(h.sent) || 0,
    left,
    daily_limit: h.daily_limit ?? null,
    event_days: h.event_days ?? null,
    friend_codes: Array.isArray(h.friend_codes) ? h.friend_codes : [],
    customer_name: h.customer_name || null,
    contact: workerContact(h, order),
    customer_note: h.customer_note || null,
    worker_note: h.worker_note || null,
    bot_added: !!h.bot_added,
    bot_number: h.bot_number || null,
    assigned_at: h.assigned_at || null,
    deadline_at: h.deadline_at || null,
    event_start: h.event_start || null,
    event_end: h.event_end || null,
    last_delivery_at: h.last_delivery_at || null,
    completed_at: h.completed_at || null,
    can_send_today: canSendToday(h.last_delivery_at, now, resetHourWib),
    task: workerTask(h, now, resetHourWib),
    is_reorder: !!h.reorder_of,
    reorder_code: h.reorder_of ? prevCode || null : null,
    ...workerSplitInfo(h),
  };
}
export function ratingSummary(rows) {
  const r = rows.map((x) => Number(x.rating)).filter((n) => n >= 1 && n <= 5);
  const dist = [1, 2, 3, 4, 5].map((s) => r.filter((n) => n === s).length);
  return { count: r.length, avg: r.length ? Math.round((r.reduce((a, b) => a + b, 0) / r.length) * 100) / 100 : null, dist };
}

// ── Permintaan refund pembeli (Tahap C) ──
// complaint "refund_request:{json}" (port REFUND_REQUEST:{json} lama). Refund PENUH
// diajukan selama belum ada worker → router menahan order sampai admin memutuskan.
export function isRefundRequest(complaint) {
  return String(complaint ?? "").startsWith("refund_request");
}
export function isFullRefundRequest(complaint) {
  if (!isRefundRequest(complaint)) return false;
  try {
    const j = JSON.parse(String(complaint).slice("refund_request".length).replace(/^:/, "") || "{}");
    return j.kind !== "partial";
  } catch {
    return true; // format rusak → anggap penuh (aman: order ditahan, admin memutuskan)
  }
}
// Kolom Complaint Flag lama → format baru (dipakai migrasi Tahap D).
export function mapLegacyComplaint(v) {
  const s = String(v ?? "").trim();
  if (!s) return null;
  const up = s.toUpperCase();
  if (up.startsWith("REFUND_REQUEST")) {
    let j = {};
    try {
      j = JSON.parse(s.slice("REFUND_REQUEST".length).replace(/^:/, "") || "{}") || {};
    } catch {}
    const reason = String(j.reason || "").slice(0, 300);
    const refundTo = [j.bank, j.account].filter(Boolean).join(" ").slice(0, 100) || null;
    return `refund_request:${JSON.stringify({ kind: "full", reason, refund_to: refundTo, proof_url: null, at: "" })}`;
  }
  if (up.startsWith("REFUND_REJECTED")) return "refund_rejected";
  const m = s.match(/^PARTIAL_REFUND:(\d+)h=Rp(\d+)$/i);
  if (m) return `partial:${Number(m[1])}h=${Number(m[2])}`;
  if (up === "REFUND") return "refund";
  return s.slice(0, 200);
}

// ═══ TAMBAL (21/12/2026): kiriman susulan hari terlewat, khusus admin, order Reguler ═══
// Worker kadang lupa menekan "Kirim" untuk satu hari Sky. Kirim harian hanya boleh sekali per
// hari Sky (canSendToday + heart_deliveries_daily_once), jadi hari yang terlewat tidak bisa
// dicatat lewat alur biasa. Tambal = baris kiriman 'sent' ber-reason TAMBAL_REASON dengan
// sky_day = hari yang terlewat, upah normal, tanpa mengubah last_delivery_at.
export const TAMBAL_REASON = "Tambal (admin)";
export const TAMBAL_MAX_DAYS = 14; // maksimal hari per satu aksi Tambal
const TAMBAL_LOOKBACK_DAYS = 400;
export function isTambalDelivery(d) {
  return d?.status === "sent" && String(d?.reason || "").startsWith(TAMBAL_REASON);
}

/**
 * Selang order tidak bisa dikirim: status kerja worker ≠ running (libur/banwave/update — sama
 * dengan pausedDays) DAN order dijeda. Jeda order direkam di admin_audit_log
 * (heart_pause_toggle {queue_status}); jeda otomatis saat banwave tidak punya baris audit
 * sendiri → dianggap mulai dari masuk banwave terakhir sebelum order dilanjutkan.
 * statusLog [{status, at}], pauseEvents [{at, to: "paused"|"running"}]. Hasil: [[msAwal, msAkhir]].
 */
export function tambalPauseIntervals(statusLog, pauseEvents, now = new Date()) {
  const end = new Date(now).getTime();
  const out = [];
  const log = [...(statusLog || [])].map((e) => ({ status: String(e.status || "running").toLowerCase(), t: new Date(e.at).getTime() })).filter((e) => Number.isFinite(e.t)).sort((a, b) => a.t - b.t);
  let cur = "running";
  let curAt = null;
  for (const e of log) {
    if (cur !== "running" && curAt != null) out.push([curAt, e.t]);
    cur = e.status;
    curAt = e.t;
  }
  if (cur !== "running" && curAt != null) out.push([curAt, end]);
  const ev = [...(pauseEvents || [])].map((e) => ({ to: e.to, t: new Date(e.at).getTime() })).filter((e) => Number.isFinite(e.t) && (e.to === "paused" || e.to === "running")).sort((a, b) => a.t - b.t);
  let open = null;
  for (const e of ev) {
    if (e.to === "paused") {
      if (open == null) open = e.t;
    } else {
      if (open == null) {
        // Dilanjutkan tanpa catatan jeda → jeda otomatis banwave: mulai dari masuk banwave terakhir.
        const bw = log.filter((x) => x.status === "banwave" && x.t <= e.t).pop();
        if (bw) open = bw.t;
      }
      if (open != null) out.push([open, e.t]);
      open = null;
    }
  }
  if (open != null) out.push([open, end]);
  return out.filter(([a, b]) => b > a);
}

/** Waktu (ms) worker SEKARANG mulai memegang order: split/reassign terakhir atau kiriman
 *  terakhir worker lain — mana yang paling baru. null = tidak pernah berpindah. */
export function tambalHolderSince(h, deliveries = [], moveEvents = []) {
  let t = null;
  const up = (x) => {
    const ms = x instanceof Date ? x.getTime() : Date.parse(x);
    if (Number.isFinite(ms) && (t == null || ms > t)) t = ms;
  };
  for (const e of Array.isArray(h?.split_history) ? h.split_history : []) if (e?.at) up(e.at);
  for (const e of moveEvents || []) if (e?.at) up(e.at);
  for (const d of deliveries || []) if (d.worker_id && h?.worker_id && d.worker_id !== h.worker_id && d.delivered_at) up(d.delivered_at);
  return t;
}
/** Limit harian yang berlaku pada waktu `atMs`: riwayat perubahan [{at, before, after}]
 *  (audit heart_daily_limit / heart_edit) dijalankan mundur dari limit sekarang. */
export function tambalDailyAt(current, changes, atMs) {
  const later = [...(changes || [])].map((c) => ({ t: Date.parse(c.at), before: Number(c.before) })).filter((c) => Number.isFinite(c.t) && c.t > atMs).sort((a, b) => a.t - b.t);
  const v = later.length && Number.isFinite(later[0].before) && later[0].before > 0 ? later[0].before : Number(current);
  return Math.floor(Number(v) || 0);
}

/**
 * Rencana Tambal satu order Reguler (murni). Hari terlewat = hari Sky TANPA kiriman di antara
 * awal hitungan dan KEMARIN (hari Sky berjalan masih bisa dikirim biasa). Arah aman: bila
 * ragu, hari itu TIDAK bisa ditambal.
 *  • Hari yang order-nya SEMPAT dijeda atau status worker SEMPAT bukan running — walau sebentar
 *    (pauseIntervals) — tidak dihitung terlewat: jeda saat jam kirim berarti heart memang
 *    sengaja tidak dikirim, bukan lupa menekan tombol.
 *  • Hari yang sudah tertutup kiriman gabungan (Backfill admin beberapa hari) tidak dihitung.
 *  • Hanya masa worker SEKARANG memegang order: setelah split / reassign / kiriman terakhir
 *    worker lain (tambalHolderSince), mulai hari Sky BERIKUTNYA. Hari yang terlewat oleh worker
 *    sebelumnya tidak pernah dikreditkan ke pemegang baru.
 *  • Awal hitungan: kiriman LIVE pertama pemegang sekarang; belum ada → sehari setelah kiriman
 *    lama (migrasi) terakhir; belum ada kiriman sama sekali → hari Sky bot di-add.
 *  • Jumlah per hari = limit harian yang BERLAKU hari itu (dailyChanges), tidak lebih dari
 *    paket harian produk (productDaily) — bukan limit hari ini.
 *  • Dibatasi sisa order; bila hari terlewat lebih banyak, yang dipakai hari TERBARU.
 *  h: heart_orders; deliveries: SEMUA baris heart_deliveries order ini ({id, worker_id,
 *  delivered_at, sky_day, amount, status, source, reason, adjusts_id}).
 *  Hasil { ok, why, missed, days[] (urut naik), items[{day, amount}], min_day, voided_days, ... }.
 *  Menambal n hari = n hari TERAKHIR dari days.
 */
export function tambalPlan({ h, deliveries = [], pauseIntervals = [], moveEvents = [], dailyChanges = [], productDaily = null, now = new Date(), resetHour = 15 }) {
  const left = Math.max(0, (Number(h?.qty) || 0) - (Number(h?.sent) || 0));
  const maxDaily = Number(productDaily) > 0 ? Math.floor(Number(productDaily)) : null;
  const capDaily = (n) => (maxDaily ? Math.min(n, maxDaily) : n);
  const daily = capDaily(Math.floor(Number(h?.daily_limit) || 0));
  const base = { ok: false, why: null, missed: 0, days: [], items: [], amount: Math.min(daily, left), daily, max_daily: maxDaily, left, due_days: 0, paused_days: 0, covered_days: 0, start_at: null, from_day: null, min_day: null, holder_since: null, voided_days: [] };
  const no = (why) => ({ ...base, why });
  if (!h) return no("Order tidak ditemukan");
  if (h.product_type !== "reguler") return no("Tambal hanya untuk order Reguler.");
  if (!h.worker_id) return no("Order belum punya worker.");
  if (h.queue_status === "paused") return no("Order sedang dijeda — lanjutkan dulu sebelum menambal.");
  if (h.queue_status !== "running") return no(`Status antrean ${h.queue_status} — tidak bisa ditambal.`);
  if (!h.bot_added) return no("Bot belum di-add.");
  if (left <= 0) return no("Tidak ada sisa heart.");
  if (daily <= 0) return no("Limit harian 0.");
  const startAt = h.bot_added_at || h.assigned_at || h.created_at;
  const startMs = startAt ? new Date(startAt).getTime() : NaN;
  if (!Number.isFinite(startMs)) return no("Tanggal mulai order tidak diketahui.");
  const todayStart = skyDayStart(now, resetHour).getTime();
  const botStart = Math.max(skyDayStart(new Date(startMs), resetHour).getTime(), todayStart - TAMBAL_LOOKBACK_DAYS * DAY_MS);
  const botDay = skyDay(new Date(botStart), resetHour);
  const nextDay = (day) => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
  // Masa pemegang sekarang: hari Sky setelah ia menerima order.
  const since = tambalHolderSince(h, deliveries, moveEvents);
  const holderDay = since == null ? null : nextDay(skyDay(new Date(since), resetHour));
  // Jumlah efektif per kiriman (kirim + koreksinya).
  const adj = {};
  for (const d of deliveries) if (d.status === "adjust" && d.adjusts_id) adj[d.adjusts_id] = (adj[d.adjusts_id] || 0) + (Number(d.amount) || 0);
  const pos = [];
  const voided = new Set();
  for (const d of deliveries) {
    if (!["sent", "bonus", "legacy"].includes(d.status)) continue;
    const eff = (Number(d.amount) || 0) + (adj[d.id] || 0);
    const day = String(d.sky_day || "").slice(0, 10);
    if (!day || day < botDay) continue;
    if (eff <= 0) {
      if (adj[d.id]) voided.add(day);
      continue;
    }
    pos.push({ day, eff, live: (d.source || "live") === "live", tambal: isTambalDelivery(d), mine: !d.worker_id || d.worker_id === h.worker_id });
  }
  // Baris tambal tidak ikut menentukan awal hitungan (kalau ikut, menambal hari terbaru akan
  // "menghapus" hari terlewat yang lebih lama). Kiriman worker lain juga tidak.
  const inTenure = (x) => !holderDay || x.day >= holderDay;
  const liveDays = pos.filter((x) => x.live && !x.tambal && x.mine && inTenure(x)).map((x) => x.day).sort();
  const oldDays = pos.filter((x) => !x.live).map((x) => x.day).sort();
  let fromDay = liveDays.length ? liveDays[0] : oldDays.length ? nextDay(oldDays[oldDays.length - 1]) : botDay;
  if (holderDay && fromDay < holderDay) fromDay = holderDay;
  const covered = new Set();
  let surplus = 0;
  for (const x of pos) {
    if (x.day < fromDay) continue;
    covered.add(x.day);
    // Kiriman lebih besar dari limit harian yang berlaku HARI ITU = kiriman gabungan beberapa hari.
    const dayEnd = Date.parse(`${x.day}T00:00:00Z`) - WIB_OFFSET_MS + resetHour * 3600 * 1000 + DAY_MS - 1;
    const then = capDaily(tambalDailyAt(h.daily_limit, dailyChanges, dayEnd)) || daily;
    surplus += Math.max(0, Math.ceil(x.eff / then) - 1);
  }
  const touched = (a, b) => (pauseIntervals || []).some(([s, e]) => Math.min(e, b) > Math.max(s, a));
  let due = 0;
  let pausedDays = 0;
  let coveredDays = 0;
  const open = [];
  for (let t = botStart; t < todayStart; t += DAY_MS) {
    const day = skyDay(new Date(t), resetHour);
    if (day < fromDay) continue;
    due++;
    if (covered.has(day)) {
      coveredDays++;
      continue;
    }
    if (touched(t, t + DAY_MS)) {
      pausedDays++;
      continue;
    }
    open.push({ day, amount: Math.max(0, capDaily(tambalDailyAt(h.daily_limit, dailyChanges, t + DAY_MS - 1))) });
  }
  // Kiriman gabungan menutup hari kosong TERAWAL; batas sisa order memakai hari TERBARU.
  const rest = open.slice(Math.min(surplus, open.length)).filter((x) => x.amount > 0);
  const items = [];
  let room = left;
  for (let i = rest.length - 1; i >= 0 && room > 0; i--) {
    items.unshift(rest[i]);
    room -= rest[i].amount;
  }
  const days = items.map((x) => x.day);
  const out = { ...base, start_at: new Date(startMs).toISOString(), from_day: fromDay, min_day: fromDay, holder_since: since == null ? null : new Date(since).toISOString(), due_days: due, paused_days: pausedDays, covered_days: coveredDays, missed: days.length, days, items, voided_days: days.filter((d) => voided.has(d)) };
  if (!days.length) return { ...out, why: "Tidak ada hari terlewat." };
  return { ...out, ok: true };
}
