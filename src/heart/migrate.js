// ═══════════════════════════════════════════════════════════
// Heart Tahap D — migrasi data sistem lama (sheet SkyraHeartStore_System)
// → orders + heart_*. MURNI (tanpa I/O): snapshot (nilai tab sheet,
// array-of-rows termasuk header) → rencana baris DB + angka rekonsiliasi.
//
// Prinsip:
// - Lossless: setiap baris sumber disimpan mentah (legacy_raw / heart_legacy_logs.raw /
//   legacy_status), tidak ada yang dibuang.
// - Deterministik: id order & kode order diturunkan dari Record ID lama
//   (md5) → menjalankan ulang menghasilkan baris yang sama (idempoten).
// - Gagal keras: status/produk/worker lama yang tidak dikenal → throw
//   (tidak ada tebakan diam-diam).
// - Upah per baris log = legacyWageRows (port persis getPayrollMonthly lama).
// - Worker dirujuk dengan NAMA (worker_name); id di-resolve di SQL commit
//   supaya worker yang sudah dibuat admin sebelum cutover tetap dipakai.
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import * as L from "./logic.js";

export const HEART_GAME_SLUG = "heart-sky-service";
export const LEGACY_PAYPAL_RATE = 17000; // ADDENDUM #7
const DAY_MS = 24 * 3600 * 1000;

// ── util ──────────────────────────────────────────────────
const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex");
/** UUID deterministik (format v4) dari kunci teks. */
export function legacyUuid(key) {
  const h = md5(`heart-legacy:${key}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const str = (v) => (v == null ? "" : String(v)).trim();
const num = (v) => {
  const s = str(v);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Waktu sheet (WIB) → Date. Format: "dd/mm/yyyy H:MM[:SS]", "dd/mm/yyyy", "yyyy-mm-dd HH:MM". */
export function parseWib(v) {
  const s = str(v);
  if (!s) return null;
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, d, mo, y, h = "0", mi = "0", se = "0"] = m;
    return new Date(Date.UTC(+y, +mo - 1, +d, +h - 7, +mi, +se));
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0", se = "0"] = m;
    return new Date(Date.UTC(+y, +mo - 1, +d, +h - 7, +mi, +se));
  }
  return "invalid";
}
const iso = (d) => (d && d !== "invalid" ? d.toISOString() : null);
function wibYmd(d) {
  return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}
/** Kode order migrasi: HRT-yyyymmdd-XXXXXX (6 hex dari md5 Record ID). */
export function legacyOrderCode(record, orderTime) {
  return `HRT-${wibYmd(orderTime)}-${md5(`code:${record}`).slice(0, 6).toUpperCase()}`;
}

/** Tab (array baris + header) → array objek {header: nilai, _row: nomor baris sheet}. */
export function tabObjects(values, headerRow = 0) {
  if (!Array.isArray(values) || !values.length) return [];
  const h = values[headerRow].map((x) => str(x));
  const out = [];
  for (let i = headerRow + 1; i < values.length; i++) {
    const r = values[i] || [];
    const o = { _row: i + 1 };
    h.forEach((k, j) => {
      if (k) o[k] = r[j] == null ? "" : String(r[j]);
    });
    o._raw = r.map((x) => (x == null ? "" : String(x)));
    out.push(o);
  }
  return out;
}

// ── pemetaan status (gagal keras untuk nilai tak dikenal) ──
const PRODUCT = { "heart instant": "instant", "heart special": "special", "heart reguler": "reguler", "heart event": "event" };
export function mapProduct(label) {
  const t = PRODUCT[str(label).toLowerCase()];
  if (!t) throw new Error(`Produk lama tidak dikenal: "${label}"`);
  return t;
}
// MASTER_ORDERS Status × Payment Status → orders.status
const ORDER_STATUS = { completed: "done", running: "fulfilling", cancelled: "cancelled", "waiting payment": "expired", pending: "paid" };
export function mapOrderStatus(status) {
  const s = ORDER_STATUS[str(status).toLowerCase()];
  if (!s) throw new Error(`Status order lama tidak dikenal: "${status}"`);
  return s;
}
// Status antrean lama → heart_orders.queue_status
// "Waiting" (InstantQueue/SpecialQueue): sudah dapat worker, belum mulai kirim → tetap antrean berjalan.
const QUEUE_STATUS = { completed: "done", done: "done", running: "running", "waiting bot": "running", waiting: "running", queued: "running", pending: "running", paused: "paused", expired: "expired", cancelled: "cancelled" };
export function mapQueueStatus(status, paused) {
  const s = QUEUE_STATUS[str(status).toLowerCase()];
  if (!s) throw new Error(`Status antrean lama tidak dikenal: "${status}"`);
  if (s === "running" && str(paused) && str(paused) !== "0" && str(paused).toLowerCase() !== "false") return "paused";
  return s;
}
const PAY_METHOD = { qris: "legacy_qris", paypal: "legacy_paypal", wise: "legacy_wise" };
const WORKER_STATUS = { running: "running", holiday: "holiday", update: "update", banwave: "banwave" };

function splitFriendCodes(s) {
  return str(s)
    .split(/[,\n;]+/)
    .map((x) => x.trim())
    .map((x) => {
      const n = L.normFriendCode(x);
      return n === null ? x : n; // tidak valid → simpan apa adanya (lossless)
    })
    .filter((x) => x);
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ═══ NORMALISASI TAB ARSIP ═════════════════════════════════
// archiveOldData (sistem lama, Minggu 03:00) memindahkan baris ke Archive_Orders /
// Archive_Logs yang memakai header PENDEK. Samakan ke header MASTER, lalu validasi
// kolom wajib supaya perubahan header tidak pernah membuat baris "hilang" diam-diam.
export const ARCHIVE_ORDER_ALIASES = { Record: "Record ID", Time: "Order Time", Customer: "Customer Name", Code: "Friends Code", Type: "Order Type", Payment: "Payment Status", Complaint: "Complaint Flag", Updated: "Last Update", PriceIDR: "Price IDR", PriceUSD: "Price USD" };
export const ARCHIVE_LOG_ALIASES = { Record: "Record ID" };
const ORDER_REQUIRED = ["Record ID", "Order Time", "Product", "Qty", "Payment Status", "Status", "Price IDR"];
const LOG_REQUIRED = ["Time", "Record ID", "Product", "Worker", "Amount", "Status"];

function normalizeTab(values, aliases, required, tab) {
  const rows = tabObjects(values || []);
  if (!values || !values.length) return [];
  const header = new Set(values[0].map((x) => str(x)));
  for (const [a, b] of Object.entries(aliases)) if (header.has(a) && !header.has(b)) header.add(b);
  const missing = required.filter((k) => !header.has(k));
  const nonBlank = rows.filter((r) => r._raw.some((x) => str(x)));
  if (missing.length && nonBlank.length) throw new Error(`${tab}: kolom wajib tidak ditemukan (${missing.join(", ")}) — header berubah?`);
  for (const o of rows) for (const [a, b] of Object.entries(aliases)) if (o[a] !== undefined && o[b] === undefined) o[b] = o[a];
  return nonBlank.map((o) => ({ ...o, _tab: tab }));
}

/** Semua baris order lama (MASTER + Archive) dengan header MASTER. */
export function legacyOrderRows(snap) {
  const rows = [
    ...normalizeTab(snap.MASTER_ORDERS, {}, ORDER_REQUIRED, "MASTER_ORDERS"),
    ...normalizeTab(snap.Archive_Orders, ARCHIVE_ORDER_ALIASES, ORDER_REQUIRED, "Archive_Orders"),
  ];
  for (const o of rows) if (!str(o["Record ID"])) throw new Error(`${o._tab} baris ${o._row}: Record ID kosong`);
  return rows;
}

/** Semua baris log lama (DeliveryLogs_MASTER + Archive_Logs) dengan header MASTER. */
export function legacyLogRows(snap) {
  const rows = [
    ...normalizeTab(snap.DeliveryLogs_MASTER, {}, LOG_REQUIRED, "DeliveryLogs_MASTER"),
    ...normalizeTab(snap.Archive_Logs, ARCHIVE_LOG_ALIASES, LOG_REQUIRED, "Archive_Logs"),
  ];
  for (const l of rows) if (!str(l["Record ID"])) throw new Error(`${l._tab} baris ${l._row}: Record ID kosong (log tidak bisa ditautkan)`);
  return rows;
}

// ═══ RENCANA MIGRASI ══════════════════════════════════════
/**
 * @param snap {MASTER_ORDERS, Archive_Orders?, DeliveryLogs_MASTER, Archive_Logs?, InstantQueue,
 *   SpecialQueue, RegulerQueue, EventQueue, Workers, WorkerRates, WorkerFinance, Settings_safe?}
 *   (nilai tab mentah, baris 1 = header). Settings_safe = objek {kunci: nilai} TANPA PIN/token.
 * @param opts {instantDays, specialDays, penaltyPer100, workerAliases}
 */
export function buildMigration(snap, opts = {}) {
  const instantDays = opts.instantDays ?? 3;
  const specialDays = opts.specialDays ?? 3;
  const penaltyPer100 = opts.penaltyPer100 ?? 2000;
  // Keputusan owner (lihat migrate-decisions.js). null = tanpa keputusan (dipakai tes fixture).
  const decisions = opts.decisions || null;
  const warnings = [];

  // ── Orders (MASTER + Archive) ──
  const master = legacyOrderRows(snap);
  const byRec = new Map();
  for (const o of master) {
    const rec = str(o["Record ID"]);
    if (byRec.has(rec)) throw new Error(`Record ID dobel: ${rec}`);
    byRec.set(rec, o);
  }

  // ── Antrean ──
  const queues = new Map(); // rec → {tab, row}
  for (const tab of ["InstantQueue", "SpecialQueue", "RegulerQueue", "EventQueue"]) {
    for (const q of tabObjects(snap[tab] || [])) {
      const rec = str(q["Record ID"]);
      if (!rec) continue;
      if (queues.has(rec)) throw new Error(`Record ${rec} ada di 2 antrean`);
      queues.set(rec, { tab, ...q });
    }
  }

  // ── Log ──
  const logRows = legacyLogRows(snap);

  // ── Worker ──
  const wTab = tabObjects(snap.Workers || []);
  const rateTab = tabObjects(snap.WorkerRates || []);
  const rates = {};
  for (const r of rateTab) {
    const w = str(r.Worker);
    if (w) rates[w] = { instant: num(r["Heart Instant"]) || 0, special: num(r["Heart Special"]) || 0, reguler: num(r["Heart Reguler"]) || 0 };
  }
  const settings = snap.Settings_safe || {};
  const resignedNames = str(settings["Resigned Names"]).split(",").map((x) => x.trim()).filter(Boolean);
  const workerNames = new Set();
  wTab.forEach((r) => str(r["Worker Name"]) && workerNames.add(str(r["Worker Name"])));
  resignedNames.forEach((n) => workerNames.add(n));
  master.forEach((o) => str(o.Worker) && workerNames.add(str(o.Worker)));
  const NON_WORKER = new Set(["Admin", "System", "Owner", "Auto", "Buyer", ""]);
  const isWorker = (n) => workerNames.has(n);

  // log: worker yang muncul di kiriman heart tapi bukan worker → gagal keras
  for (const l of logRows) {
    const w = str(l.Worker);
    if (PRODUCT[str(l.Product).toLowerCase()] && !isWorker(w) && !NON_WORKER.has(w)) throw new Error(`Worker tidak dikenal di log baris ${l._row}: "${w}"`);
  }

  const lastActivity = {};
  for (const l of logRows) {
    const w = str(l.Worker);
    const t = parseWib(l.Time);
    if (isWorker(w) && t && t !== "invalid" && (!lastActivity[w] || t > lastActivity[w])) lastActivity[w] = t;
  }
  const workers = [...workerNames].sort().map((name) => {
    const row = wTab.find((r) => str(r["Worker Name"]) === name);
    const base = row
      ? L.mapLegacyWorker({ name, instantLimit: row["Instant Limit"], specialLimit: row["Special Limit"], regulerLimit: row["Reguler Limit"], instant: row.Instant, special: row.Special, reguler: row.Reguler, status: row.Status, eventStatus: row["Event Status"] })
      : { name, limit_instant: 0, limit_special: 0, limit_reguler: 0, open_instant: false, open_special: false, open_reguler: false, open_event: false, status: "resigned" };
    if (resignedNames.includes(name)) base.status = "resigned";
    const r = rates[name] || {};
    const ws = str(settings[`Worker ${name} Status`]).toLowerCase();
    return {
      ...base,
      work_status: WORKER_STATUS[ws] || "running",
      rate_instant_100: r.instant ?? null,
      rate_special_100: r.special ?? null,
      rate_reguler_100: r.reguler ?? null,
      resigned_at: base.status === "resigned" ? iso(lastActivity[name] || null) : null,
      group_url: str(settings[`Heart Group ${name} URL`]) || null,
    };
  });

  // ── status log worker (SYSTEM / Worker Status) ──
  const statusLog = {};
  const statusRows = [];
  for (const l of logRows) {
    if (str(l["Record ID"]) !== "SYSTEM" || !/worker status/i.test(str(l.Product))) continue;
    const w = str(l.Worker);
    const st = WORKER_STATUS[str(l.Status).toLowerCase()];
    const t = parseWib(l.Time);
    if (!isWorker(w) || !st || !t || t === "invalid") continue;
    (statusLog[w] ||= []).push({ status: st, at: t });
    statusRows.push({ worker_name: w, status: st, at: t.toISOString(), legacy_row: l._row });
  }

  // ── waktu kirim terakhir sebenarnya per order (Last Delivery di antrean hanya tanggal) ──
  const lastSent = {};
  for (const l of logRows) {
    const rec = str(l["Record ID"]);
    if (!rec || rec === "SYSTEM" || !PRODUCT[str(l.Product).toLowerCase()]) continue;
    const st = str(l.Status);
    if (!/^(Delivered|Partial Received|Bonus|Migrated|Backfill)/i.test(st)) continue;
    if (!(num(l.Amount) > 0)) continue;
    const t = parseWib(l.Time);
    if (t && t !== "invalid" && (!lastSent[rec] || t > lastSent[rec])) lastSent[rec] = t;
  }

  // ── Orders → orders + heart_orders ──
  const orders = [];
  const heartOrders = [];
  const codes = new Set();
  const legacyOrdersForWage = {};
  for (const o of master) {
    const rec = str(o["Record ID"]);
    const type = mapProduct(o.Product);
    const ot = parseWib(o["Order Time"]);
    if (!ot || ot === "invalid") throw new Error(`Order Time tidak valid: ${rec} "${o["Order Time"]}"`);
    const statusOrder = mapOrderStatus(o.Status);
    const pay = str(o["Payment Status"]).toLowerCase();
    if (!["paid", "unpaid"].includes(pay)) throw new Error(`Payment Status tidak dikenal: ${rec} "${o["Payment Status"]}"`);
    const paid = pay === "paid";
    if (statusOrder === "done" && !paid) throw new Error(`Completed tapi Unpaid: ${rec}`);
    const q = queues.get(rec) || null;
    const notes = L.parseLegacyNotes(o.Notes);
    const legacyType = str(o["Order Type"]);
    const migratedType = /^migrated$/i.test(legacyType);
    const masterQty = num(o.Qty) || 0;
    const priceIdr = num(o["Price IDR"]) ?? 0;
    const priceUsd = num(o["Price USD"]);
    const id = legacyUuid(rec);
    const code = legacyOrderCode(rec, ot);
    if (codes.has(code)) throw new Error(`Kode order bentrok: ${code}`);
    codes.add(code);

    // qty heart, hari event, daily
    let qty = masterQty;
    let eventDays = null;
    let daily = null;
    if (type === "event") {
      eventDays = masterQty;
      daily = num(q?.["Daily Limit"]) || 100;
      qty = num(q?.["Qty Total"]) || eventDays * daily;
    } else if (type === "reguler") {
      qty = num(q?.["Qty Total"]) || masterQty;
      daily = num(q?.["Daily Limit"]) ?? L.regulerDaily(qty);
    } else if (q) {
      qty = num(q["Qty Order"]) || masterQty;
    }
    if (q && type !== "event" && qty !== masterQty) warnings.push(`${rec}: qty master ${masterQty} ≠ antrean ${qty} (dipakai antrean)`);

    // status antrean
    let queueStatus;
    if (q) queueStatus = mapQueueStatus(q.Status, q.Paused);
    else if (statusOrder === "cancelled" || statusOrder === "expired") queueStatus = "cancelled";
    else if (statusOrder === "done") queueStatus = "done";
    else if (statusOrder === "paid") queueStatus = "waiting";
    else throw new Error(`${rec}: status ${o.Status} tanpa baris antrean`);
    if (statusOrder === "cancelled" && queueStatus !== "cancelled") {
      warnings.push(`${rec}: order Cancelled tapi antrean ${q?.Status} → queue cancelled`);
      queueStatus = "cancelled";
    }
    if (statusOrder === "done" && queueStatus !== "done") {
      warnings.push(`${rec}: order Completed tapi antrean ${q?.Status} → queue done`);
      queueStatus = "done";
    }
    if (statusOrder === "fulfilling" && !["running", "paused", "expired", "waiting"].includes(queueStatus)) {
      throw new Error(`${rec}: order Running tapi antrean ${q?.Status}`);
    }

    let sent = num(q?.Sent ?? q?.["Amount Sent"]) || 0;
    if (sent > qty) {
      warnings.push(`${rec}: sent ${sent} > qty ${qty} → dibatasi qty`);
      sent = qty;
    }
    const start = parseWib(q?.["Start Time"]);
    const startedAt = start && start !== "invalid" ? start : null;
    const workerName = str(o.Worker) || str(q?.Worker) || null;
    if (workerName && !isWorker(workerName)) throw new Error(`${rec}: worker "${workerName}" tidak dikenal`);
    if (q && str(q.Worker) && workerName && str(q.Worker) !== workerName) warnings.push(`${rec}: worker master ${workerName} ≠ antrean ${q.Worker} (dipakai master)`);
    const completed = parseWib(q?.["Completed Time"]);
    const lastDel = lastSent[rec] || null;
    const qLast = parseWib(q?.["Last Delivery"]);
    const botAddedAt = parseWib(q?.["Bot Added"]);
    const lastUpdate = parseWib(o["Last Update"]);
    const contactRaw = str(o.Contact);
    const contactNorm = contactRaw ? L.normContact(contactRaw) : null;
    const isEmail = EMAIL_RE.test(contactRaw);
    const complaint = L.mapLegacyComplaint(o["Complaint Flag"]);
    const partial = str(o["Complaint Flag"]).match(/^PARTIAL_REFUND:(\d+)h=Rp(\d+)$/i);
    const refunded = /^refund$/i.test(str(o["Complaint Flag"]));
    const fulfillEnd = parseWib(q?.["Fulfill End"]);
    const preAt = parseWib(notes.preorder_at);
    const endAt = parseWib(notes.event_end);
    const reorderRec = notes.reorder_record && byRec.has(notes.reorder_record) ? notes.reorder_record : null;
    if (notes.reorder_record && !reorderRec) warnings.push(`${rec}: [REORDER:${notes.reorder_record}] tidak ditemukan → reorder_of kosong (tetap di legacy_raw)`);
    const payKey = str(notes.payment_method_legacy).toLowerCase();
    const paymentMethod = PAY_METHOD[payKey] || "legacy_qris";
    const productName = `${type === "reguler" ? "Regular" : type[0].toUpperCase() + type.slice(1)} ${type === "event" ? `${eventDays} Days` : `${masterQty} Heart`}`;
    const sku = type === "event" ? `heart-event-${eventDays}` : `heart-${type}-${masterQty}`;

    orders.push({
      id,
      order_code: code,
      game_slug: HEART_GAME_SLUG,
      product_name: productName,
      supplier_sku: sku,
      product_price_idr: priceIdr,
      supplier: "heart",
      phone: isEmail ? null : contactRaw || "-",
      email: isEmail ? contactRaw.toLowerCase() : null,
      custom_data: { buyer_name: str(o["Customer Name"]) || null, friend_codes: splitFriendCodes(o["Friends Code"]), legacy_record_id: rec },
      notes: null,
      voucher_code: str(o["Voucher Code"]) || null,
      voucher_discount_idr: num(o["Voucher Disc IDR"]) || 0,
      subtotal_idr: priceIdr + (num(o["Voucher Disc IDR"]) || 0),
      total_idr: priceIdr,
      payment_method: paymentMethod,
      payment_channel: notes.payment_method_legacy || "QRIS",
      payment_meta: { legacy: true, usd: priceUsd, method: notes.payment_method_legacy || "QRIS" },
      status: statusOrder,
      created_at: ot.toISOString(),
      paid_at: paid ? ot.toISOString() : null,
      fulfilling_at: paid && statusOrder !== "cancelled" ? iso(startedAt || botAddedAt || ot) : null,
      fulfilled_at: statusOrder === "done" ? iso((completed && completed !== "invalid" ? completed : null) || lastDel || lastUpdate || ot) : null,
      expires_at: ot.toISOString(),
      updated_at: iso(lastUpdate && lastUpdate !== "invalid" ? lastUpdate : ot),
      qty: 1,
      refunded_at: refunded ? iso(lastUpdate && lastUpdate !== "invalid" ? lastUpdate : ot) : null,
      refund_mode: refunded ? "manual" : null,
      refunded_by: refunded ? "legacy" : null,
      tg_paid_notified_at: paid ? ot.toISOString() : null,
      tg_pending_notified_at: ot.toISOString(),
    });

    const legacyRaw = {
      tab: o._tab,
      row: o._row,
      master: Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_"))),
      queue: q ? { tab: q.tab, row: q._row, values: q._raw } : null,
    };
    heartOrders.push({
      order_id: id,
      legacy_record_id: rec,
      product_type: type,
      qty,
      event_days: eventDays,
      friend_codes: splitFriendCodes(o["Friends Code"]),
      customer_name: str(o["Customer Name"]) || null,
      contact: contactNorm || null,
      worker_name: workerName,
      worker_rate_snap: num(o.WorkerRateSnap),
      assigned_at: iso(startedAt || (workerName && paid ? botAddedAt || ot : null)),
      queue_status: queueStatus,
      sent,
      daily_limit: type === "reguler" || type === "event" ? daily : null,
      last_delivery_at: iso(lastDel || (qLast && qLast !== "invalid" ? qLast : null)),
      bot_added: !!str(q?.["Bot Added"]),
      bot_added_at: iso(botAddedAt),
      bot_number: str(q?.["Bot Number"]) || null,
      event_start: iso(preAt),
      event_end: iso(endAt || fulfillEnd),
      deadline_at: (type === "instant" || type === "special") && startedAt ? L.deadlineAt(startedAt, type === "instant" ? instantDays : specialDays, 0).toISOString() : null,
      completed_at: queueStatus === "done" ? iso((completed && completed !== "invalid" ? completed : null) || lastDel || lastUpdate) : null,
      customer_note: notes.customer_note,
      rating: num(o.Rating) && num(o.Rating) >= 1 && num(o.Rating) <= 5 ? num(o.Rating) : null,
      feedback: str(o.Feedback) || null,
      complaint,
      refund_heart: partial ? Number(partial[1]) : 0,
      refund_idr: partial ? Number(partial[2]) : refunded ? priceIdr : 0,
      split_history: notes.split_history,
      reorder_of: reorderRec ? legacyUuid(reorderRec) : null,
      voucher_code: str(o["Voucher Code"]) || null,
      voucher_pct: num(o["Voucher Pct"]),
      voucher_disc_idr: num(o["Voucher Disc IDR"]),
      source: migratedType ? "migrated" : "web",
      price_usd: priceUsd,
      payment_method_legacy: notes.payment_method_legacy,
      channel_tag: notes.channel_tag,
      returning_discount_pct: notes.returning_discount_pct,
      legacy_raw: legacyRaw,
      created_at: ot.toISOString(),
      updated_at: iso(lastUpdate && lastUpdate !== "invalid" ? lastUpdate : ot),
    });
    legacyOrdersForWage[rec] = { qty, migrated: migratedType, startedAt, orderTime: ot };
  }

  // ── Log → deliveries / legacy logs (+ upah persis payroll lama) ──
  const logsForWage = logRows.map((l) => {
    const t = parseWib(l.Time);
    return {
      worker: str(l.Worker),
      record: str(l["Record ID"]),
      product: PRODUCT[str(l.Product).toLowerCase()] || "other",
      amount: num(l.Amount) || 0,
      rate: str(l.Rate) === "" ? null : num(l.Rate),
      time: t && t !== "invalid" ? t : null,
      status: str(l.Status),
    };
  });
  const wageByIdx = new Map();
  for (const w of workerNames) {
    for (const r of L.legacyWageRows(w, logsForWage, { orders: legacyOrdersForWage, rates, statusLog, instantDays, specialDays, penaltyPer100 })) wageByIdx.set(r.idx, r);
  }

  const deliveries = [];
  const legacyLogs = [];
  const orphanRecords = new Set();
  logRows.forEach((l, idx) => {
    const lw = logsForWage[idx];
    const rec = lw.record;
    const cls = L.classifyLegacyLog({ record: rec, product: str(l.Product), status: lw.status, amount: lw.amount });
    const raw = { tab: l._tab, row: l._row, values: l._raw };
    const asDelivery = cls.table === "delivery" && isWorker(lw.worker) && lw.time;
    if (asDelivery && !byRec.has(rec)) orphanRecords.add(rec);
    if (asDelivery) {
      const w = wageByIdx.get(idx);
      deliveries.push({
        order_id: legacyUuid(rec),
        record: rec,
        worker_name: lw.worker,
        product_type: lw.product,
        delivered_at: lw.time.toISOString(),
        sky_day: L.skyDay(lw.time, 15),
        amount: lw.amount,
        bot_number: str(l.Bot) || null,
        status: cls.status,
        source: "migrated",
        reason: null,
        legacy_status: lw.status || null,
        legacy_row: l._tab === "DeliveryLogs_MASTER" ? l._row : null,
        legacy_key: `${l._tab}:${l._row}`,
        claimed: !!str(l.Claimed) && str(l.Claimed).toLowerCase() !== "false",
        rate_snap: w ? w.rate : 0,
        late: w ? !!w.late : false,
        wage_idr: w ? round2(w.wage) : 0,
        wage_counted_amount: w ? w.amount : 0,
        raw,
      });
    } else {
      if (cls.table === "delivery") warnings.push(`log ${l._tab}:${l._row} (${lw.worker || "-"}/${lw.status}) disimpan sebagai legacy log (bukan worker/tanpa waktu)`);
      legacyLogs.push({
        legacy_row: l._tab === "DeliveryLogs_MASTER" ? l._row : null,
        legacy_key: `${l._tab}:${l._row}`,
        logged_at: iso(lw.time),
        record_id: rec || null,
        order_id: rec && byRec.has(rec) ? legacyUuid(rec) : null,
        product: str(l.Product) || null,
        worker_name: str(l.Worker) || null,
        worker_ref: isWorker(lw.worker) ? lw.worker : null,
        bot: str(l.Bot) || null,
        amount: lw.amount,
        status: lw.status || null,
        claimed: str(l.Claimed) || null,
        rate: str(l.Rate) || null,
        kind: cls.kind,
        raw,
      });
    }
  });
  // amount negatif di baris 'delivery' tidak diizinkan constraint → harus tidak ada
  for (const d of deliveries) if (d.amount < 0) throw new Error(`Kiriman negatif di ${d.legacy_key}`);

  // Order yatim (dihapus dari MASTER tapi punya kiriman bergaji) → order placeholder
  // (status cancelled, source migrated) supaya kiriman & payroll tetap utuh.
  for (const rec of orphanRecords) {
    const first = deliveries.find((d) => d.record === rec);
    const ot = new Date(first.delivered_at);
    const id = legacyUuid(rec);
    const type = first.product_type;
    const code = legacyOrderCode(rec, ot);
    if (codes.has(code)) throw new Error(`Kode order bentrok (yatim): ${code}`);
    codes.add(code);
    const q = queues.get(rec);
    orders.push({
      id, order_code: code, game_slug: HEART_GAME_SLUG, product_name: `Legacy ${rec} (order dihapus di sistem lama)`, supplier_sku: null,
      product_price_idr: 0, supplier: "heart", phone: "-", email: null,
      custom_data: { legacy_record_id: rec, orphan: true }, notes: null, voucher_code: null, voucher_discount_idr: 0,
      subtotal_idr: 0, total_idr: 0, payment_method: "legacy_qris", payment_channel: null, payment_meta: { legacy: true, orphan: true },
      status: "cancelled", created_at: ot.toISOString(), paid_at: null, fulfilling_at: null, fulfilled_at: null, expires_at: ot.toISOString(),
      updated_at: ot.toISOString(), qty: 1, refunded_at: null, refund_mode: null, refunded_by: null,
      tg_paid_notified_at: ot.toISOString(), tg_pending_notified_at: ot.toISOString(),
    });
    const sentSum = deliveries.filter((d) => d.record === rec).reduce((a, d) => a + d.amount, 0);
    const qSent = num(q?.Sent ?? q?.["Amount Sent"]) || 0;
    const oQty = Math.max(num(q?.["Qty Total"] ?? q?.["Qty Order"]) || 0, sentSum, qSent);
    heartOrders.push({
      order_id: id, legacy_record_id: rec, product_type: type, qty: oQty, event_days: null,
      friend_codes: [], customer_name: null, contact: null, worker_name: first.worker_name, worker_rate_snap: null, assigned_at: null,
      queue_status: "cancelled", sent: qSent, daily_limit: null, last_delivery_at: null, bot_added: false, bot_added_at: null, bot_number: null,
      event_start: null, event_end: null, deadline_at: null, completed_at: null, customer_note: null, rating: null, feedback: null,
      complaint: null, refund_heart: 0, refund_idr: 0, split_history: [], reorder_of: null, voucher_code: null, voucher_pct: null,
      voucher_disc_idr: null, source: "migrated", price_usd: null, payment_method_legacy: null, channel_tag: null, returning_discount_pct: null,
      legacy_raw: { orphan: true, note: "Record tidak ada di MASTER_ORDERS; dibuat dari DeliveryLogs/antrean", queue: q ? { tab: q.tab, row: q._row, values: q._raw } : null },
      created_at: ot.toISOString(), updated_at: ot.toISOString(),
    });
    warnings.push(`${rec}: order yatim (tidak ada di MASTER) → placeholder ${code} status cancelled`);
  }
  if (decisions) {
    const approved = new Map((decisions.approvedOrphans || []).map((a) => [a.record, a]));
    for (const rec of orphanRecords) {
      if (!approved.has(rec)) throw new Error(`${rec}: order yatim belum disetujui owner (tambahkan ke approvedOrphans bila disetujui)`);
      const h = heartOrders.find((x) => x.legacy_record_id === rec);
      h.legacy_raw.owner_decision = `Placeholder batal disetujui owner ${decisions.confirmedAt}`;
    }
  }
  // Log non-kiriman untuk record yatim yang kini punya placeholder → tautkan.
  for (const l of legacyLogs) if (!l.order_id && l.record_id && orphanRecords.has(l.record_id)) l.order_id = legacyUuid(l.record_id);
  // Log yang tetap tidak tertaut ke order mana pun:
  //  - bernominal (≠0) → GAGAL KERAS (heart/uang tidak boleh hilang dari rekonsiliasi);
  //  - nominal 0 (catatan admin: Refund/Reassign untuk order yang sudah dihapus di sistem lama)
  //    → disimpan utuh di legacy log + peringatan.
  const unlinkedLogs = [];
  for (const l of legacyLogs) {
    if (l.order_id || !l.record_id || l.record_id === "SYSTEM") continue;
    if ((Number(l.amount) || 0) !== 0) throw new Error(`Log yatim bernominal ${l.legacy_key} (${l.record_id}, ${l.amount}) — order tidak ada di MASTER/Archive`);
    unlinkedLogs.push({ legacy_key: l.legacy_key, record_id: l.record_id, product: l.product, status: l.status });
    warnings.push(`log ${l.legacy_key} (${l.record_id}/${l.product}) tanpa order (dihapus di sistem lama, nominal 0) → hanya legacy log`);
  }
  // sent_offset = sent (antrean lama) − Σ kiriman migrasi. Data lama tidak selalu
  // konsisten (Adjustment disimpan di legacy log, log pra-migrasi Maret, dll.);
  // checkConsistency membandingkan Σkiriman + offset dengan sent supaya order lama
  // tidak memicu alert palsu, sementara kiriman live tetap diperiksa.
  const delSum = {};
  for (const d of deliveries) delSum[d.order_id] = (delSum[d.order_id] || 0) + d.amount;
  for (const h of heartOrders) h.legacy_raw.sent_offset = h.sent - (delSum[h.order_id] || 0);
  if (decisions) {
    for (const c of decisions.confirmedSent || []) {
      const h = heartOrders.find((x) => x.legacy_record_id === c.record);
      if (!h) throw new Error(`Keputusan owner: order ${c.record} tidak ada di snapshot`);
      const dsum = delSum[h.order_id] || 0;
      const fail = (msg) => {
        throw new Error(`Keputusan owner ${c.record}: ${msg} — data sumber tidak sesuai yang dikonfirmasi, cek ulang`);
      };
      if (c.qty !== undefined && h.qty !== c.qty) fail(`qty = ${h.qty}, dikonfirmasi ${c.qty}`);
      if (c.sent !== undefined && h.sent !== c.sent) fail(`sent = ${h.sent}, dikonfirmasi ${c.sent}`);
      if (c.min_sent !== undefined && h.sent < c.min_sent) fail(`sent = ${h.sent}, kurang dari ${c.min_sent} yang dikonfirmasi`);
      if (c.queue_status !== undefined && h.queue_status !== c.queue_status) fail(`status = ${h.queue_status}, dikonfirmasi ${c.queue_status}`);
      if (c.sent_equals_deliveries && h.sent !== dsum) fail(`sent ${h.sent} ≠ Σkiriman ${dsum}`);
      h.legacy_raw.owner_decision = `Koreksi kepencet 2x netral; terkirim ${h.sent} dari ${h.qty} (≥${c.min_sent ?? c.sent} dikonfirmasi owner/worker ${decisions.confirmedAt}); log koreksi tetap utuh di legacy log`;
      const got = { deliveries_amount: dsum };
      warnings.push(`${c.record}: keputusan owner — terkirim ${h.sent}/${h.qty}, Σkiriman ${got.deliveries_amount} (cocok)`);
    }
    for (const a of decisions.approvedOrphans || []) {
      const id = legacyUuid(a.record);
      const n = deliveries.filter((d) => d.order_id === id).length + legacyLogs.filter((l) => l.order_id === id).length;
      if (!orphanRecords.has(a.record)) throw new Error(`Keputusan owner: ${a.record} bukan order yatim di snapshot ini`);
      if (a.logs !== undefined && n !== a.logs) throw new Error(`Keputusan owner ${a.record}: ${n} log tertaut, dikonfirmasi ${a.logs}`);
    }
  }
  for (const rec of queues.keys()) if (!byRec.has(rec) && !orphanRecords.has(rec)) warnings.push(`antrean ${rec} tanpa order & tanpa kiriman → hanya di legacy_raw (tidak dibuat)`);

  // ── WorkerFinance → heart_payroll_adjustments ──
  const KIND = { bonus: "bonus", deduction: "deduction", payment: "payment", withdraw: "withdraw" };
  const adjustments = [];
  for (const f of tabObjects(snap.WorkerFinance || [])) {
    if (!f._raw.some((x) => str(x))) continue;
    const kind = KIND[str(f.Type).toLowerCase()];
    if (!kind) throw new Error(`WorkerFinance baris ${f._row}: tipe "${f.Type}" tidak dikenal`);
    const w = str(f.Worker);
    if (!isWorker(w)) throw new Error(`WorkerFinance baris ${f._row}: worker "${w}" tidak dikenal`);
    const t = parseWib(f.Date);
    if (!t || t === "invalid") throw new Error(`WorkerFinance baris ${f._row}: tanggal "${f.Date}"`);
    const amt = Math.abs(num(f.Amount) || 0);
    if (!(amt > 0)) {
      warnings.push(`WorkerFinance baris ${f._row}: nominal 0 dilewati`);
      continue;
    }
    adjustments.push({ worker_name: w, month: `${L.monthKeyWib(t)}-01`, kind, amount_idr: amt, note: `[LEGACY WorkerFinance:${f._row}] ${str(f.Notes)}`.trim(), created_at: t.toISOString(), legacy_key: `WorkerFinance:${f._row}`, legacy_amount: str(f.Amount) });
  }

  // ── Payroll bulanan lama (rekap) ──
  const payroll = {};
  for (const w of workerNames) {
    const rows = [...wageByIdx.values()].filter((r) => logsForWage[r.idx].worker === w);
    const fin = adjustments.filter((a) => a.worker_name === w).map((a) => ({ month: a.month.slice(0, 7), kind: a.kind, amount_idr: a.amount_idr }));
    const months = L.legacyPayrollMonthly(rows, fin);
    // penalti = selisih rate normal − rate efektif pada baris telat
    for (const r of rows) {
      if (!r.late) continue;
      const base = Number(logsForWage[r.idx].rate) > 0 ? Number(logsForWage[r.idx].rate) : Number(rates[w]?.[r.product]) || 0;
      months[r.monthKey].penalty = (months[r.monthKey].penalty || 0) + (r.amount / 100) * (base - r.rate);
    }
    payroll[w] = months;
  }
  const payrollMonths = [];
  for (const [w, months] of Object.entries(payroll)) {
    for (const m of Object.values(months)) {
      const payments = adjustments.filter((a) => a.worker_name === w && a.month.slice(0, 7) === m.monthKey && (a.kind === "payment" || a.kind === "withdraw"));
      payrollMonths.push({
        worker_name: w,
        month: `${m.monthKey}-01`,
        gross_idr: round2(m.delivery),
        penalty_idr: round2(m.penalty || 0),
        bonus_idr: round2(m.bonus),
        deduction_idr: round2(m.deduction),
        net_idr: Math.round(m.total),
        paid_idr: Math.round(m.paid),
        paid_at: payments.length ? payments.map((p) => p.created_at).sort().at(-1) : null,
        snapshot: { source: "migrated", delivery: round2(m.delivery), bonus: m.bonus, deduction: m.deduction, payment: m.payment, withdraw: m.withdraw, total: Math.round(m.total), paid: Math.round(m.paid), balance: Math.round(m.balance) },
      });
    }
  }

  // Keputusan owner: gaji bulan tertentu sudah dibayar di luar sistem lama.
  if (decisions) {
    for (const p of decisions.payrollPaid || []) {
      const m = payrollMonths.find((x) => x.worker_name === p.worker && x.month === `${p.month}-01`);
      if (!m) throw new Error(`Keputusan owner: payroll ${p.worker} ${p.month} tidak ada`);
      if (m.net_idr !== p.amount_idr) throw new Error(`Keputusan owner: payroll ${p.worker} ${p.month} = ${m.net_idr}, dikonfirmasi ${p.amount_idr}`);
      const due = m.net_idr - m.paid_idr;
      if (due <= 0) throw new Error(`Keputusan owner: payroll ${p.worker} ${p.month} sudah lunas di data lama`);
      const note = `[OWNER ${decisions.confirmedAt}] Gaji ${p.month} sudah dibayar di luar sistem lama (dikonfirmasi owner; tanggal bayar tidak diketahui)`;
      adjustments.push({ worker_name: p.worker, month: m.month, kind: "payment", amount_idr: due, note, created_at: new Date(`${decisions.confirmedAt}T00:00:00+07:00`).toISOString(), legacy_key: `owner:payroll-paid:${p.worker}:${p.month}`, legacy_amount: String(due) });
      m.paid_idr += due;
      m.paid_at = null; // tanggal bayar sebenarnya tidak diketahui
      m.snapshot = { ...m.snapshot, paid: m.paid_idr, balance: m.net_idr - m.paid_idr, payment: (m.snapshot.payment || 0) + due, owner_decision: note };
      warnings.push(`payroll ${p.worker} ${p.month}: ditandai sudah dibayar (Rp${due}) — keputusan owner`);
    }
  }

  const settingsOut = [];
  for (const w of workers) if (w.group_url && /^https:\/\/(chat\.whatsapp\.com|wa\.me)\//.test(w.group_url)) settingsOut.push({ key: `group_url:${w.name}`, value: w.group_url });
  const blacklist = str(settings.Blacklist)
    .split(/[,\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((c) => ({ contact: L.normContact(c), friend_code: null, reason: "[LEGACY] Settings › Blacklist" }));

  const plan = {
    workers: workers.map(({ group_url, ...w }) => w),
    orders,
    heartOrders,
    deliveries,
    legacyLogs,
    statusLog: statusRows,
    adjustments,
    payrollMonths,
    settings: settingsOut,
    blacklist,
    unlinkedLogs,
    warnings,
  };
  plan.expected = expectedTotals(plan);
  return plan;
}

// ── Angka pembanding (dipakai dry-run & dicek ulang di SQL commit) ──
export function expectedTotals(plan) {
  const count = (arr, f) => arr.reduce((m, x) => ((m[f(x)] = (m[f(x)] || 0) + 1), m), {});
  const sum = (arr, f, g) => arr.reduce((m, x) => ((m[f(x)] = round2((m[f(x)] || 0) + g(x))), m), {});
  const paidOrders = plan.orders.filter((o) => o.paid_at && !o.refunded_at && o.status !== "cancelled");
  const wageMonth = {};
  for (const d of plan.deliveries) {
    const k = `${d.worker_name}|${L.monthKeyWib(d.delivered_at)}`;
    wageMonth[k] = round2((wageMonth[k] || 0) + d.wage_idr);
  }
  return {
    orders: plan.orders.length,
    orders_by_status: count(plan.orders, (o) => o.status),
    queue_by_status: count(plan.heartOrders, (h) => h.queue_status),
    by_product: count(plan.heartOrders, (h) => h.product_type),
    sum_sent: plan.heartOrders.reduce((a, h) => a + h.sent, 0),
    sum_qty: plan.heartOrders.reduce((a, h) => a + h.qty, 0),
    deliveries: plan.deliveries.length,
    deliveries_amount: plan.deliveries.reduce((a, d) => a + d.amount, 0),
    deliveries_wage: round2(plan.deliveries.reduce((a, d) => a + d.wage_idr, 0)),
    legacy_logs: plan.legacyLogs.length,
    adjustments: plan.adjustments.length,
    adjustments_idr: round2(plan.adjustments.reduce((a, x) => a + x.amount_idr, 0)),
    omzet_by_month: sum(paidOrders, (o) => L.monthKeyWib(o.paid_at), (o) => Number(o.total_idr) || 0),
    wage_by_worker_month: wageMonth,
    running: plan.heartOrders.filter((h) => ["running", "paused"].includes(h.queue_status)).length,
  };
}

// ── Rekonsiliasi terhadap angka sumber (sheet) ──
export function reconcile(snap, plan) {
  const res = [];
  const add = (name, want, got, note) => res.push({ name, want, got, diff: typeof want === "number" && typeof got === "number" ? round2(got - want) : want === got ? 0 : "≠", note });
  const all = legacyOrderRows(snap);
  const masterN = all.filter((o) => o._tab === "MASTER_ORDERS").length;
  const archN = all.length - masterN;
  const orphans = plan.orders.filter((o) => o.custom_data?.orphan).length;
  add("jumlah order (MASTER+Archive) + yatim", masterN + archN + orphans, plan.orders.length, archN ? `Archive_Orders ${archN}` : "Archive_Orders kosong");
  const master = all;
  const st = {};
  master.forEach((o) => (st[str(o.Status)] = (st[str(o.Status)] || 0) + 1));
  const ex = plan.expected.orders_by_status;
  add("Completed → done", st.Completed || 0, ex.done || 0);
  add("Running → fulfilling", st.Running || 0, ex.fulfilling || 0);
  add("Cancelled → cancelled (+yatim)", (st.Cancelled || 0) + orphans, ex.cancelled || 0);
  add("Waiting Payment → expired", st["Waiting Payment"] || 0, ex.expired || 0);
  // omzet: Paid & bukan Cancelled (definisi LPH HEART)
  const omzet = master.filter((o) => /^paid$/i.test(str(o["Payment Status"])) && !/^cancelled$/i.test(str(o.Status))).reduce((a, o) => a + (num(o["Price IDR"]) || 0), 0);
  const omzetPlan = plan.orders.filter((o) => o.paid_at && o.status !== "cancelled").reduce((a, o) => a + o.total_idr, 0);
  add("omzet Paid non-Cancelled (Rp)", omzet, omzetPlan);
  // sent antrean
  let qsent = 0;
  for (const tab of ["InstantQueue", "SpecialQueue", "RegulerQueue", "EventQueue"]) for (const q of tabObjects(snap[tab] || [])) qsent += num(q.Sent ?? q["Amount Sent"]) || 0;
  const orphanSent = 0;
  add("Σ sent antrean", qsent, plan.expected.sum_sent + orphanSent, "orders.sent = nilai antrean lama");
  // kiriman log heart (tabel delivery)
  const logAll = legacyLogRows(snap);
  const archLogs = logAll.filter((l) => l._tab === "Archive_Logs").length;
  add("baris log = deliveries + legacy_logs", logAll.length, plan.deliveries.length + plan.legacyLogs.length, archLogs ? `Archive_Logs ${archLogs}` : "Archive_Logs kosong");
  const recs = new Set(plan.orders.map((o) => o.custom_data?.legacy_record_id).filter(Boolean));
  add("log Archive_Logs tertaut ke order", archLogs, logAll.filter((l) => l._tab === "Archive_Logs" && (str(l["Record ID"]) === "SYSTEM" || recs.has(str(l["Record ID"])) || plan.unlinkedLogs.some((u) => u.legacy_key === `Archive_Logs:${l._row}`))).length);
  add("log yatim bernominal", 0, plan.legacyLogs.filter((l) => !l.order_id && l.record_id && l.record_id !== "SYSTEM" && (Number(l.amount) || 0) !== 0).length);
  // Running per produk
  add("order Running (antrean running/paused/waiting)", st.Running || 0, plan.heartOrders.filter((h) => ["running", "paused", "waiting", "expired"].includes(h.queue_status) && plan.orders.find((o) => o.id === h.order_id)?.status === "fulfilling").length);
  return res;
}

/** Payroll lama per worker-bulan vs pembayaran tercatat ("Auto-paid [YYYY-MM]") di WorkerFinance. */
export function payrollVsPaid(plan) {
  const out = [];
  for (const m of plan.payrollMonths) {
    const auto = plan.adjustments.filter((a) => a.worker_name === m.worker_name && a.kind === "payment" && new RegExp(`Auto-paid \\[${m.month.slice(0, 7)}\\]`).test(a.note));
    const autoSum = auto.reduce((x, a) => x + a.amount_idr, 0);
    out.push({ worker: m.worker_name, month: m.month.slice(0, 7), total: m.net_idr, paid: m.paid_idr, auto_paid: autoSum || null, balance: m.net_idr - m.paid_idr });
  }
  return out.sort((a, b) => (a.month + a.worker < b.month + b.worker ? -1 : 1));
}

/** payrollMonthly (kode sistem baru) atas baris migrasi = payroll lama? */
export function payrollParity(plan) {
  const out = [];
  const meta = Object.fromEntries(plan.heartOrders.map((h) => [h.order_id, h]));
  for (const w of new Set(plan.payrollMonths.map((m) => m.worker_name))) {
    const dels = plan.deliveries
      .filter((d) => d.worker_name === w)
      .map((d, i) => ({ id: i, order_id: d.order_id, delivered_at: d.delivered_at, amount: d.amount, wage_idr: d.wage_idr, status: d.status, source: "migrated", product_type: d.product_type, order_qty: meta[d.order_id]?.qty, order_source: meta[d.order_id]?.source }));
    const adj = plan.adjustments.filter((a) => a.worker_name === w);
    const neu = Object.fromEntries(L.payrollMonthly(dels, adj).map((m) => [m.monthKey, m]));
    for (const m of plan.payrollMonths.filter((x) => x.worker_name === w)) {
      const k = m.month.slice(0, 7);
      out.push({ worker: w, month: k, legacy_total: m.net_idr, new_total: neu[k]?.total ?? 0, diff: (neu[k]?.total ?? 0) - m.net_idr });
    }
  }
  return out;
}

/** Konsistensi Σkiriman vs sent per order (seperti checkConsistency). */
export function sentConsistency(plan) {
  const sum = {};
  for (const d of plan.deliveries) sum[d.order_id] = (sum[d.order_id] || 0) + d.amount;
  const adj = {};
  for (const l of plan.legacyLogs) if (l.kind === "adjustment" && l.order_id) adj[l.order_id] = (adj[l.order_id] || 0) + (Number(l.amount) || 0);
  const out = { equal: 0, differ: [] };
  for (const h of plan.heartOrders) {
    if (h.source === "migrated") continue;
    const s = (sum[h.order_id] || 0) + (adj[h.order_id] || 0);
    if (s === h.sent) out.equal++;
    else out.differ.push({ rec: h.legacy_record_id, status: h.queue_status, sent: h.sent, sum_deliveries_plus_adjust: s });
  }
  return out;
}

/** Bagi array menjadi potongan untuk staging. */
export function chunk(arr, size = 400) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Payload staging per jenis (tanpa kolom bantu JS). */
export function stagePayload(plan, { currentMonth = L.monthKeyWib(new Date()) } = {}) {
  const strip = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  return {
    workers: plan.workers,
    orders: plan.orders,
    heart_orders: plan.heartOrders,
    deliveries: plan.deliveries.map((d) => strip(d, ["record", "wage_counted_amount"])),
    legacy_logs: plan.legacyLogs,
    status_log: plan.statusLog,
    adjustments: plan.adjustments.map((a) => strip(a, ["legacy_amount"])),
    // Rekap hanya untuk bulan yang sudah lewat; bulan berjalan dihitung live dari kiriman.
    payroll_months: plan.payrollMonths.filter((m) => m.month.slice(0, 7) < currentMonth),
    settings: plan.settings,
    blacklist: plan.blacklist,
    expected: [
      {
        orders: plan.expected.orders,
        heart_orders: plan.heartOrders.length,
        deliveries: plan.expected.deliveries,
        deliveries_amount: plan.expected.deliveries_amount,
        deliveries_wage: plan.expected.deliveries_wage,
        legacy_logs: plan.expected.legacy_logs,
        adjustments: plan.expected.adjustments,
        adjustments_idr: plan.expected.adjustments_idr,
        sum_sent: plan.expected.sum_sent,
        omzet_idr: round2(Object.values(plan.expected.omzet_by_month).reduce((a, b) => a + b, 0)),
        running: plan.expected.running,
        wage_by_worker_month: plan.expected.wage_by_worker_month,
      },
    ],
  };
}

export const _test = { parseWib, splitFriendCodes, DAY_MS };
