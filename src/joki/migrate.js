// ═══════════════════════════════════════════════════════════
// Joki (Sky) Tahap A — migrasi data sistem lama (sheet SkyraJokiStore_System)
// → orders + jsky_*. MURNI (tanpa I/O): snapshot (nilai tab, array baris
// termasuk header) → rencana baris DB + angka rekonsiliasi.
//
// Prinsip (sama dengan Heart, src/heart/migrate.js):
// - Lossless: baris sumber disimpan di legacy_raw (KECUALI kolom Credentials —
//   kredensial akun pembeli TIDAK PERNAH ikut; hanya platform / friend code).
// - Deterministik: id & kode order diturunkan dari Record lama (md5).
// - Gagal keras: status/tipe/worker/header lama yang tidak dikenal → throw.
//   Data aneh yang butuh keputusan owner → src/joki/migrate-decisions.js.
// - Worker dirujuk dengan NAMA; id di-resolve di SQL commit/sinkron.
// ═══════════════════════════════════════════════════════════
import crypto from "node:crypto";
import * as LG from "./legacy.js";
import * as JL from "./logic.js";
import { REDACTED, looksLikeCredential, findCredentialStrings } from "./redact.js";

export const JOKI_GAME_SLUG = "joki-sky";
export const JOKI_SUPPLIER = "joki-sky";

const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex");
/** UUID deterministik (format v4) dari Record lama — namespace berbeda dengan Heart. */
export function legacyUuid(record) {
  const h = md5(`joki-legacy:${record}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const str = (v) => (v == null ? "" : String(v)).trim();
const numOrNull = (v) => {
  const s = str(v);
  if (!s) return null;
  const n = LG.sheetNum(s);
  return Number.isFinite(n) ? n : null;
};
const round2 = (n) => Math.round(Number(n) * 100) / 100;
function wibYmd(d) {
  return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}
/** Kode order migrasi: JKS-yyyymmdd-XXXXXX (6 hex md5 Record). */
export function legacyOrderCode(record, orderTime) {
  return `JKS-${wibYmd(orderTime)}-${md5(`code:${record}`).slice(0, 6).toUpperCase()}`;
}
export function slugify(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
export const productSku = (name) => `joki-sky-${slugify(name)}`;
function time(v, what) {
  const d = LG.sheetDate(v);
  if (d && isNaN(d.getTime())) throw new Error(`${what}: waktu tidak valid "${v}"`);
  return d;
}
const iso = (d) => (d ? d.toISOString() : null);

// ── Header wajib per tab (urutan kolom dipakai kode lama via indeks) ──
export const ORDER_HEADER = ["Record", "Time", "Customer", "Contact", "Product", "LoginMethod", "LoginPlatform", "Credentials", "Payment", "Worker", "Status", "Complaint", "Source", "Notes", "Updated", "PriceIDR", "PriceUSD", "Rating", "Feedback", "WorkerCost", "RatesVersion", "SplitTo", "VoucherCode", "VoucherPct", "VoucherDiscIDR", "PromoGift", "RushData", "RushOwner", "RushWorker"];
export const PROOF_HEADER = ["Time", "Record", "Worker", "Image", "Notes", "Type", "Service", "Day"];
const FIN_HEADER = ["Date", "Worker", "Type", "Amount", "Notes"];
const WORKER_HEADER = ["Worker", "Status", "Candle Run", "Other Service", "Telegram Chat ID", "In Rush Status"];
const PRICE_HEADER = ["Category", "Name", "IDR", "USD", "Days", "Notes"];
const RATE_HEADER = ["Service", "Rate"];
const PROMO_HEADER = ["RuleID", "TriggerService", "TriggerQty"];

function checkHeader(tab, values, want, { optional = false } = {}) {
  if (!Array.isArray(values) || !values.length) {
    if (optional) return [];
    throw new Error(`snapshot: tab ${tab} tidak ada / kosong`);
  }
  const h = values[0].map(str);
  want.forEach((w, i) => {
    if (h[i] !== w) throw new Error(`${tab}: header kolom ${i + 1} = "${h[i] ?? ""}", harap "${w}" — header berubah?`);
  });
  return values.slice(1).map((r, i) => ({ row: i + 2, v: r || [] })).filter((x) => x.v.some((c) => str(c)));
}

// ── Pemetaan ──
const CATEGORY = { "Candle Run": "candle_run", "Other Service": "other", "In Rush Service": "in_rush" };
const LOGIN = { "Via Login": "login", "Via Gandeng": "gandeng" };
const PAY = { qris: "legacy_qris", paypal: "legacy_paypal", wise: "legacy_wise" };
const FIN_KIND = { Payment: "payment", Withdraw: "withdraw", Bonus: "bonus", Deduction: "deduction" };
const CHANNELS = ["Instagram", "WhatsApp", "Telegram", "Facebook", "Discord", "Twitter", "TikTok", "Email", "Line"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Payment × Status lama → orders.status + jsky_orders.queue_status. */
export function mapStatus(payment, status, hasWorker) {
  const p = str(payment);
  const s = str(status);
  if (p !== "Paid" && p !== "Unpaid") throw new Error(`Payment lama tidak dikenal: "${payment}"`);
  if (p === "Unpaid") {
    if (s === "Cancelled") return { status: "cancelled", queue: "cancelled" };
    if (s === "Waiting Payment") return { status: "expired", queue: "cancelled" }; // tidak membuat order pending baru
    throw new Error(`Kombinasi lama tidak dikenal: Unpaid × ${s || "(kosong)"}`);
  }
  if (s === "Completed") return { status: "done", queue: "done" };
  if (s === "Running") return { status: "fulfilling", queue: hasWorker ? "running" : "waiting" };
  // markOrderPaid lama: Paid tanpa worker → "Pending" (menunggu worker). Bukan 'paid' supaya poller tidak mengambilnya.
  if (s === "Pending") return { status: "fulfilling", queue: "waiting" };
  if (s === "Cancelled") return { status: "cancelled", queue: "cancelled" };
  throw new Error(`Kombinasi lama tidak dikenal: Paid × ${s || "(kosong)"}`);
}

/** Complaint lama → {complaint, refund_meta}. */
export function mapComplaint(v) {
  const s = str(v);
  if (!s) return { complaint: null, refund_meta: null };
  if (s === "REFUND") return { complaint: "refund", refund_meta: null };
  if (s === "REFUND_REJECTED") return { complaint: "refund_rejected", refund_meta: null };
  if (s === "REFUND_REQUEST") return { complaint: "refund_request", refund_meta: null };
  if (s.startsWith("REFUND_REQUEST:")) {
    // Selalu objek (bukan null), termasuk "REFUND_REQUEST:null": kode lama (getPayrollMonthlyJoki)
    // hanya menghitung pendingRefunds untuk "REFUND_REQUEST" persis → refund_meta null = penanda itu.
    const raw = s.slice("REFUND_REQUEST:".length);
    let meta;
    try {
      meta = JSON.parse(raw);
    } catch {
      meta = null;
    }
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) meta = { raw };
    return { complaint: "refund_request", refund_meta: meta };
  }
  throw new Error(`Complaint lama tidak dikenal: "${s}"`);
}

/** Tag di kolom Notes lama → objek + sisa teks (customer_note). */
export function parseNotes(notes) {
  let s = String(notes || "");
  const t = { schedule: null, inrush: false, gift: null, reorder: null, ex: [], split: [], voucher: null, rush: null, pay: null, channel: null, returning: null };
  const take = (re, fn) => {
    s = s.replace(re, (...m) => {
      fn(m);
      return " ";
    });
  };
  take(/\[REORDER:([^\]]*)\]/g, (m) => (t.reorder = m[1].trim()));
  take(/\[Sched:(\w+)\]/g, (m) => (t.schedule = m[1].toLowerCase() === "before" ? "before" : "after"));
  take(/\[INRUSH\]/g, () => (t.inrush = true));
  take(/\[GIFT:([^\]]*)\]/g, (m) => (t.gift = m[1].trim()));
  take(/\[EX:([^\]]*)\]/g, (m) => m[1].split(",").map((x) => x.trim()).filter(Boolean).forEach((x) => t.ex.includes(x) || t.ex.push(x)));
  take(/\[SPLIT:([^\]]*)\]/g, (m) => {
    const [worker, frac] = m[1].split(":");
    const [done, total] = String(frac || "").split("/");
    t.split.push({ raw: m[1], worker: str(worker) || null, slots_done: Number(done) || 0, slots_total: Number(total) || 0 });
  });
  take(/\[VC:([A-Z0-9_-]+?)-(\d+)%\]/g, (m) => (t.voucher = { code: m[1], pct: Number(m[2]) }));
  take(/\[RUSH:(\d+)\]/g, (m) => (t.rush = Number(m[1])));
  take(/\[RETURNING([^\]]*)\]/g, (m) => (t.returning = m[1].trim() || true));
  take(new RegExp(`\\[(${CHANNELS.join("|")})\\]`, "gi"), (m) => (t.channel = CHANNELS.find((c) => c.toLowerCase() === m[1].toLowerCase())));
  take(/Pay:(\w+)/g, (m) => (t.pay = m[1]));
  const note = s.replace(/\s+/g, " ").trim();
  return { ...t, customer_note: note || null };
}

/** PriceList → katalog {name → item}. */
export function priceCatalog(priceRows) {
  const items = [];
  const byName = new Map();
  for (const { row, v } of priceRows) {
    const cat = str(v[0]);
    const name = str(v[1]);
    if (!cat || !name) continue;
    const category = CATEGORY[cat];
    if (!category) throw new Error(`PriceList baris ${row}: kategori "${cat}" tidak dikenal`);
    if (byName.has(name)) throw new Error(`PriceList: nama dobel "${name}"`);
    const days = numOrNull(v[4]);
    const it = { row, name, category, category_label: cat, price_idr: LG.sheetNum(v[2]) || 0, usd_price: numOrNull(v[3]), days: days || null, notes: str(v[5]) || null, active_from: str(v[8]) || null, active_until: str(v[9]) || null, status: str(v[10]) || null, sku: productSku(name) };
    items.push(it);
    byName.set(name, it);
  }
  const skus = new Set(items.map((i) => i.sku));
  if (skus.size !== items.length) throw new Error("PriceList: SKU bentrok setelah slugify");
  return { items, byName };
}

/** Nama produk gabungan lama → items [{service, category, qty, days, unit_idr, unit_usd, sku}] (+ unmatched). */
export function parseItems(label, catalog) {
  const parts = LG.splitProduct(String(label || ""));
  return parts.map((part) => {
    const qm = part.match(/\s+(\d+)x\s*$/i);
    const qty = qm ? parseInt(qm[1], 10) : 1;
    const base = qm ? part.replace(/\s+\d+x\s*$/i, "").trim() : part.trim();
    const it = catalog.byName.get(base);
    if (!it) return { service: base, category: null, qty, days: null, unit_idr: null, unit_usd: null, sku: null, unmatched: true };
    return { service: base, category: it.category, qty, days: it.days, unit_idr: it.price_idr, unit_usd: it.usd_price, sku: it.sku };
  });
}

/** PromoGift lama "A x3 + B x1" → [{name, qty}] (pemecah sama dengan _parseGiftStringForSlots). */
export function parseGifts(s) {
  const out = [];
  for (const p0 of String(s || "").trim().split(/\s*\+\s*/)) {
    const p = p0.trim();
    if (!p) continue;
    const m = p.match(/^(.*?)\s+x(\d+)\s*$/i);
    const name = m ? m[1].trim() : p;
    const qty = m ? parseInt(m[2], 10) : 1;
    if (name && qty > 0) out.push({ name, qty });
  }
  return out;
}

// ═══ RENCANA MIGRASI ══════════════════════════════════════
/**
 * @param snap {JOKI_ORDERS, Archive_JokiOrders?, JOKI_PROOF, JokiFinance, JokiWorkers, WorkerRates, PriceList,
 *              PromoRules, ResignAudit?} nilai tab mentah (baris 1 = header). Settings TIDAK dibaca.
 * @param opts {decisions}
 */
export function buildMigration(snap, opts = {}) {
  const decisions = opts.decisions || null;
  const warnings = [];
  const flags = { unmatched_items: [], price_mismatch: [], masked_friend_codes: 0, credentials_dropped: 0, stale_running: [], data_uri_proofs: [], non_photo_rows: {}, dup_slots: [], legacy_service_slots: 0, skipped_finance: [], skipped_orphan_proofs: [], redacted_credentials: [] };
  // Teks bebas berisi kredensial (email + password di Notes, dsb.) → diganti REDACTED; dicatat TANPA isi.
  const redact = (ref, field, text) => {
    if (!looksLikeCredential(text)) return text;
    flags.redacted_credentials.push({ ref, field });
    return REDACTED;
  };

  const master = checkHeader("JOKI_ORDERS", snap.JOKI_ORDERS, ORDER_HEADER).map((x) => ({ ...x, tab: "JOKI_ORDERS" }));
  const arch = checkHeader("Archive_JokiOrders", snap.Archive_JokiOrders, ORDER_HEADER, { optional: true }).map((x) => ({ ...x, tab: "Archive_JokiOrders" }));
  const orderRows = [...master, ...arch];
  const proofRows = checkHeader("JOKI_PROOF", snap.JOKI_PROOF, PROOF_HEADER);
  const finRows = checkHeader("JokiFinance", snap.JokiFinance, FIN_HEADER);
  const wRows = checkHeader("JokiWorkers", snap.JokiWorkers, WORKER_HEADER);
  const priceRows = checkHeader("PriceList", snap.PriceList, PRICE_HEADER);
  const rateRows = checkHeader("WorkerRates", snap.WorkerRates, RATE_HEADER);
  const promoRows = checkHeader("PromoRules", snap.PromoRules || [PROMO_HEADER], PROMO_HEADER, { optional: true });

  const catalog = priceCatalog(priceRows);
  const others = JL.otherServiceNames(catalog.items.filter((i) => i.category === "other").map((i) => i.name));

  // ── Worker ──
  const resignAt = {};
  for (const r of (snap.ResignAudit || []).slice(1)) {
    const act = str(r[1]);
    const w = str(r[2]);
    if (w && (act === "DELETE" || act === "FINALIZE")) resignAt[w] = time(r[0], `ResignAudit ${w}`);
  }
  const workers = [];
  const known = new Map();
  wRows.forEach(({ row, v }, idx) => {
    const name = str(v[0]);
    if (!name) return;
    if (known.has(name)) throw new Error(`JokiWorkers: worker dobel "${name}"`);
    const st = str(v[1]);
    let status;
    let work;
    if (st === "Running" || st === "Open") [status, work] = ["active", "running"];
    else if (st === "Holiday" || st === "Close" || st === "Closed" || st === "") [status, work] = ["active", "holiday"];
    else if (st === "Resigning") [status, work] = ["resigning", "running"];
    else throw new Error(`JokiWorkers baris ${row}: status "${st}" tidak dikenal`);
    const open = (x) => (str(x) || "Open") === "Open"; // default lama: kosong = Open
    const w = { name, status, work_status: work, tg_chat_id: str(v[4]) || null, open_cr: open(v[2]), open_other: open(v[3]), open_inrush: open(v[5]), sort_order: (idx + 1) * 10, resigned_at: null, legacy_status: st };
    workers.push(w);
    known.set(name, w);
  });
  const needWorker = (name, where) => {
    const n = str(name);
    if (!n) return null;
    if (known.has(n)) return n;
    if (resignAt[n]) {
      const w = { name: n, status: "resigned", work_status: "holiday", tg_chat_id: null, open_cr: false, open_other: false, open_inrush: false, sort_order: 1000 + workers.length, resigned_at: iso(resignAt[n]), legacy_status: "(resign, tidak ada di JokiWorkers)" };
      workers.push(w);
      known.set(n, w);
      warnings.push(`worker historis ${n} → resigned (ResignAudit ${iso(resignAt[n])})`);
      return n;
    }
    throw new Error(`${where}: worker "${n}" tidak ada di JokiWorkers maupun ResignAudit`);
  };

  // ── Orders ──
  const byRec = new Map();
  for (const o of orderRows) {
    const rec = str(o.v[LG.JO.RECORD]);
    if (!rec) throw new Error(`${o.tab} baris ${o.row}: Record kosong`);
    if (byRec.has(rec)) throw new Error(`Record dobel: ${rec}`);
    byRec.set(rec, o);
  }

  // Catatan worker untuk pembeli (JOKI_PROOF Type=note) per record
  const notesByRec = new Map();
  const orders = [];
  const jskyOrders = [];
  const codes = new Set();
  const now = opts.now ? new Date(opts.now) : new Date();
  for (const o of orderRows) {
    const v = o.v;
    const c = (i) => (v[i] == null ? "" : v[i]);
    const rec = str(c(LG.JO.RECORD));
    const ot = time(c(LG.JO.TIME), `${rec} Time`);
    if (!ot) throw new Error(`${rec}: Time kosong`);
    const upd = time(c(LG.JO.UPDATED), `${rec} Updated`) || ot;
    const workerName = needWorker(c(LG.JO.WORKER), `${rec} Worker`);
    const splitName = needWorker(c(LG.JO.SPLIT_TO), `${rec} SplitTo`);
    const st = mapStatus(c(LG.JO.PAYMENT), c(LG.JO.STATUS), !!workerName);
    const cm = mapComplaint(c(LG.JO.COMPLAINT));
    if (cm.refund_meta) for (const [k, val] of Object.entries(cm.refund_meta)) if (typeof val === "string") cm.refund_meta[k] = redact(rec, `Complaint.${k}`, val);
    const paid = str(c(LG.JO.PAYMENT)) === "Paid";
    const refunded = cm.complaint === "refund";
    const tags = parseNotes(c(LG.JO.NOTES));
    const notesHasCred = looksLikeCredential(c(LG.JO.NOTES)) || looksLikeCredential(tags.customer_note);
    if (notesHasCred) {
      flags.redacted_credentials.push({ ref: rec, field: "Notes" });
      tags.customer_note = REDACTED;
    }
    const login = LOGIN[str(c(LG.JO.LOGIN_METHOD))];
    if (!login) throw new Error(`${rec}: LoginMethod "${c(LG.JO.LOGIN_METHOD)}" tidak dikenal`);
    // Kredensial: hanya friend code (Via Gandeng) yang diambil; sisanya dibuang.
    const cred = String(c(LG.JO.CREDENTIALS) || "");
    const sep = cred.indexOf("||");
    const afterSep = sep >= 0 ? cred.slice(sep + 2) : "";
    let friendCode = null;
    if (login === "gandeng") {
      if (afterSep === "***") flags.masked_friend_codes++;
      else friendCode = afterSep.trim() || null;
    } else if (afterSep) flags.credentials_dropped++;
    const pay = tags.pay ? PAY[tags.pay.toLowerCase()] : "legacy_qris";
    if (!pay) throw new Error(`${rec}: metode bayar "Pay:${tags.pay}" tidak dikenal`);
    if (!tags.pay) warnings.push(`${rec}: tanpa tag Pay: → legacy_qris`);
    const priceIdr = LG.sheetNum(c(LG.JO.PRICE_IDR)) || 0;
    const priceUsd = numOrNull(c(LG.JO.PRICE_USD));
    const vDisc = numOrNull(c(LG.JO.VOUCHER_DISC_IDR));
    const vPct = numOrNull(c(LG.JO.VOUCHER_PCT));
    const vCode = str(c(LG.JO.VOUCHER_CODE)) || tags.voucher?.code || null;
    const items = parseItems(c(LG.JO.PRODUCT), catalog);
    for (const it of items) if (it.unmatched) flags.unmatched_items.push({ record: rec, service: it.service });
    if (items.every((i) => !i.unmatched)) {
      const sum = items.reduce((a, i) => a + i.unit_idr * i.qty, 0);
      if (sum !== priceIdr + (vDisc || 0)) flags.price_mismatch.push({ record: rec, product: str(c(LG.JO.PRODUCT)), price_idr: priceIdr, voucher_disc: vDisc || 0, pricelist_now: sum });
    }
    let rushData = null;
    const rdRaw = str(c(LG.JO.RUSH_DATA));
    if (rdRaw) {
      try {
        rushData = JSON.parse(rdRaw);
      } catch {
        warnings.push(`${rec}: RushData bukan JSON ("${rdRaw}") → disimpan mentah`);
      }
    }
    const rushBonus = Number(c(LG.JO.RUSH_WORKER)) || 0;
    const wc = str(c(LG.JO.WORKER_COST));
    const ratingN = numOrNull(c(LG.JO.RATING));
    const contactRaw = str(c(LG.JO.CONTACT));
    const isEmail = EMAIL_RE.test(contactRaw);
    const id = legacyUuid(rec);
    const code = legacyOrderCode(rec, ot);
    if (codes.has(code)) throw new Error(`Kode order bentrok: ${code}`);
    codes.add(code);
    const single = items.length === 1 && items[0].qty === 1 && !items[0].unmatched ? items[0] : null;
    if (st.status === "fulfilling" && now - ot > 45 * 86400000) flags.stale_running.push({ record: rec, since: iso(ot), product: str(c(LG.JO.PRODUCT)), worker: workerName });

    orders.push({
      id,
      order_code: code,
      product_name: str(c(LG.JO.PRODUCT)),
      supplier_sku: single ? single.sku : null,
      product_price_idr: priceIdr,
      phone: isEmail ? null : contactRaw || "-",
      email: isEmail ? contactRaw.toLowerCase() : null,
      custom_data: { buyer_name: redact(rec, "Customer", str(c(LG.JO.CUSTOMER))) || null, legacy_record_id: rec, login_method: login, login_platform: str(c(LG.JO.LOGIN_PLATFORM)) || null, ...(friendCode ? { friend_code: friendCode } : {}) },
      notes: null,
      voucher_code: vCode,
      voucher_discount_idr: vDisc || 0,
      subtotal_idr: priceIdr + (vDisc || 0),
      total_idr: priceIdr,
      payment_method: pay,
      payment_channel: tags.pay || "QRIS",
      payment_meta: { legacy: true, usd: priceUsd, method: tags.pay || "QRIS" },
      status: st.status,
      created_at: iso(ot),
      paid_at: paid ? iso(ot) : null,
      fulfilling_at: paid && st.status !== "cancelled" ? iso(ot) : null,
      fulfilled_at: st.status === "done" ? iso(upd) : null,
      expires_at: iso(ot),
      updated_at: iso(upd),
      refunded_at: refunded ? iso(upd) : null,
      refund_mode: refunded ? "manual" : null,
      refunded_by: refunded ? "legacy" : null,
      tg_paid_notified_at: paid ? iso(ot) : null,
      tg_pending_notified_at: iso(ot),
    });

    const values = Object.fromEntries(
      ORDER_HEADER.map((h, i) => {
        if (i === LG.JO.CREDENTIALS) return [h, afterSep ? "[dibuang]" : ""];
        if (i === LG.JO.NOTES && notesHasCred) return [h, REDACTED];
        if (i === LG.JO.CUSTOMER) return [h, looksLikeCredential(str(v[i])) ? REDACTED : str(v[i])];
        return [h, i === LG.JO.NOTES ? str(v[i]) : redact(rec, h, str(v[i]))];
      }),
    );
    jskyOrders.push({
      order_id: id,
      legacy_record_id: rec,
      items,
      product_label: str(c(LG.JO.PRODUCT)),
      login_method: login,
      login_platform: str(c(LG.JO.LOGIN_PLATFORM)) || null,
      friend_code: friendCode,
      schedule: tags.schedule,
      customer_name: values.Customer || null,
      contact: contactRaw || null,
      contact_type: tags.channel || "WhatsApp",
      worker_name: workerName,
      split_worker_name: splitName,
      worker_cost_snap: wc === "" ? null : Number(wc),
      rates_version: str(c(LG.JO.RATES_VERSION)) || null,
      inrush: tags.inrush || !!rushData?.inRush,
      rush_bonus_idr: rushBonus,
      rush_count: Number(rushData?.count) || tags.rush || 0,
      promo_gifts: parseGifts(c(LG.JO.PROMO_GIFT)),
      queue_status: st.queue,
      assigned_at: workerName && paid ? iso(ot) : null,
      completed_at: st.queue === "done" ? iso(upd) : null,
      customer_note: tags.customer_note,
      worker_note: null, // diisi dari JOKI_PROOF Type=note di bawah
      rating: ratingN && ratingN >= 1 && ratingN <= 5 ? ratingN : null,
      feedback: values.Feedback || null,
      complaint: cm.complaint,
      refund_meta: cm.refund_meta,
      reorder_of: null, // diisi setelah semua order dikenal
      voucher_code: vCode,
      voucher_pct: vPct ?? tags.voucher?.pct ?? null,
      voucher_disc_idr: vDisc,
      source: "migrated",
      legacy_raw: { tab: o.tab, row: o.row, values, tags: { ...tags, customer_note: undefined }, rush_data: rushData ?? (rdRaw || null), has_credentials: !!afterSep },
      created_at: iso(ot),
      updated_at: iso(upd),
    });
  }
  const jById = new Map(jskyOrders.map((j) => [j.legacy_record_id, j]));
  for (const j of jskyOrders) {
    const r = j.legacy_raw.tags.reorder;
    if (!r) continue;
    if (byRec.has(r)) j.reorder_of = legacyUuid(r);
    else warnings.push(`${j.legacy_record_id}: [REORDER:${r}] tidak ditemukan → reorder_of kosong (tetap di legacy_raw)`);
  }

  // ── JOKI_PROOF → jsky_proofs ──
  const proofs = [];
  const orphanProofRows = {};
  const slotSeen = new Map();
  const keyCount = new Map();
  for (const { row, v } of proofRows) {
    const rec = str(v[LG.JP.RECORD]);
    const type = str(v[LG.JP.TYPE]);
    const image = str(v[LG.JP.IMAGE]);
    if (!byRec.has(rec)) {
      (orphanProofRows[rec] ||= []).push(row);
      continue;
    }
    const t = time(v[LG.JP.TIME], `JOKI_PROOF baris ${row}`);
    const workerName = needWorker(v[LG.JP.WORKER], `JOKI_PROOF baris ${row}`);
    if (type === "note") {
      if (str(v[LG.JP.NOTES])) (notesByRec.get(rec) || notesByRec.set(rec, []).get(rec)).push({ row, time: iso(t), worker: workerName, text: redact(`JOKI_PROOF:${row}`, "Notes", str(v[LG.JP.NOTES])) });
      flags.non_photo_rows.note = (flags.non_photo_rows.note || 0) + 1;
      continue;
    }
    if (type !== "photo" || !image) {
      const k = type !== "photo" ? `type:${type || "(kosong)"}` : "photo tanpa Image";
      flags.non_photo_rows[k] = (flags.non_photo_rows[k] || 0) + 1;
      warnings.push(`JOKI_PROOF baris ${row} (${rec}): ${k} → tidak dimigrasi`);
      continue;
    }
    const svcRaw = str(v[LG.JP.SERVICE]);
    const isBonus = svcRaw.indexOf("BONUS:") === 0;
    const service = isBonus ? svcRaw.slice(6) : svcRaw;
    const dayRaw = str(v[LG.JP.DAY]);
    const day = /^\d+$/.test(dayRaw) && Number(dayRaw) >= 1 ? Number(dayRaw) : null;
    if (day === null) warnings.push(`JOKI_PROOF baris ${row}: Day "${dayRaw}" bukan angka → day kosong (legacy_day)`);
    if (image.startsWith("data:")) flags.data_uri_proofs.push({ row, record: rec, bytes: image.length });
    const sk = `${rec}|${service}|${isBonus}|${dayRaw}`;
    if (slotSeen.has(sk)) flags.dup_slots.push({ record: rec, service: svcRaw, day: dayRaw, rows: [slotSeen.get(sk), row] });
    else slotSeen.set(sk, row);
    // Kunci stabil dari ISI baris (bukan nomor baris): deleteSlot lama menghapus baris sheet sehingga
    // nomor baris di bawahnya bergeser — kunci isi membuat sinkron hanya memperbarui legacy_row.
    const base = `JOKI_PROOF:${md5([rec, svcRaw, dayRaw, str(v[LG.JP.TIME]), str(v[LG.JP.WORKER]), image].join("|")).slice(0, 20)}`;
    const occ = (keyCount.get(base) || 0) + 1;
    keyCount.set(base, occ);
    proofs.push({ order_id: legacyUuid(rec), record: rec, worker_name: workerName, service, day, legacy_day: day === null ? dayRaw : null, is_bonus: isBonus, legacy_url: image, notes: redact(`JOKI_PROOF:${row}`, "Notes", str(v[LG.JP.NOTES])) || null, uploaded_at: iso(t), legacy_row: row, legacy_key: occ > 1 ? `${base}#${occ}` : base });
  }
  for (const [rec, list] of notesByRec) {
    const j = jById.get(rec);
    j.worker_note = list.map((n) => n.text).join("\n\n");
    j.legacy_raw.worker_notes = list;
  }
  // Slot dengan nama layanan lama (mis. "Reborn Eden" setelah produk diganti nama) → info.
  for (const p of proofs) {
    if (p.is_bonus) continue;
    const j = jById.get(p.record);
    const svcs = LG.parseServicesFromProduct(j.product_label, others);
    if (!(p.service in svcs)) flags.legacy_service_slots++;
  }
  // Bukti tanpa order → butuh keputusan owner.
  const orphanRecs = Object.keys(orphanProofRows);
  if (orphanRecs.length) {
    const ok = new Map((decisions?.skipOrphanProofs || []).map((d) => [d.record, d]));
    for (const rec of orphanRecs) {
      const d = ok.get(rec);
      if (!d) throw new Error(`JOKI_PROOF: ${orphanProofRows[rec].length} baris untuk ${rec} yang tidak ada di JOKI_ORDERS/Archive — butuh keputusan owner (migrate-decisions.skipOrphanProofs)`);
      if (d.rows !== orphanProofRows[rec].length) throw new Error(`Keputusan owner ${rec}: ${orphanProofRows[rec].length} baris bukti, dikonfirmasi ${d.rows}`);
      flags.skipped_orphan_proofs.push({ record: rec, rows: orphanProofRows[rec] });
    }
  }
  for (const d of decisions?.skipOrphanProofs || []) if (!orphanProofRows[d.record]) throw new Error(`Keputusan owner: ${d.record} bukan bukti yatim di snapshot ini`);

  // ── JokiFinance → jsky_finance ──
  const finance = [];
  for (const { row, v } of finRows) {
    const t = time(v[0], `JokiFinance baris ${row}`);
    const w = str(v[1]);
    if (!t) {
      flags.skipped_finance.push({ row, reason: "tanggal kosong (payroll lama melewatinya)" });
      warnings.push(`JokiFinance baris ${row}: tanggal kosong → dilewati (payroll lama juga melewatinya)`);
      continue;
    }
    const kind = FIN_KIND[str(v[2])];
    if (!kind) throw new Error(`JokiFinance baris ${row}: tipe "${v[2]}" tidak dikenal`);
    const wn = needWorker(w, `JokiFinance baris ${row}`);
    if (!wn) throw new Error(`JokiFinance baris ${row}: worker kosong`);
    finance.push({ worker_name: wn, happened_at: iso(t), kind, amount_idr: Number(v[3]) || 0, note: redact(`JokiFinance:${row}`, "Notes", str(v[4])) || null, legacy_key: `JokiFinance:${row}` });
  }

  // ── Konfigurasi: tarif worker, promo bundle, pricelist ──
  const rates = rateRows.filter(({ v }) => str(v[0])).map(({ v }) => ({ service: str(v[0]), rate_idr: Number(v[1]) || 0 }));
  const promoRules = promoRows
    .filter(({ v }) => str(v[0]))
    .map(({ row, v }) => {
      let gifts = [];
      const raw = str(v[3]);
      if (raw.startsWith("[")) {
        try {
          gifts = JSON.parse(raw).map((g) => ({ name: str(g.name), qty: Number(g.qty) || 0 })).filter((g) => g.name && g.qty > 0);
        } catch {
          throw new Error(`PromoRules baris ${row}: gifts bukan JSON`);
        }
      } else if (raw && Number(v[4]) > 0) gifts = [{ name: raw, qty: Number(v[4]) }];
      const d = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(str(x)) ? str(x) : null);
      return { rule_id: str(v[0]), trigger_service: str(v[1]), trigger_qty: Number(v[2]) || 0, gifts, active: v[5] === true || str(v[5]).toLowerCase() === "true", start_date: d(v[6]), end_date: d(v[7]), notes: str(v[8]) || null };
    });
  const products = catalog.items.map((it, i) => ({ name: it.name, category: it.category, amount: it.days, unit: it.days ? "day" : null, price_idr: it.price_idr, usd_price: it.usd_price, notes: it.notes, sort_order: (i + 1) * 10, supplier_sku: it.sku }));

  const plan = { workers, orders, jskyOrders, proofs, finance, rates, promoRules, products, others, warnings, flags };
  // Gerbang terakhir: TIDAK ADA string berpola kredensial di data yang akan ditulis.
  const leaks = findCredentialStrings(stagePayload({ ...plan, expected: {} }));
  if (leaks.length) throw new Error(`kredensial masih terdeteksi setelah redaksi di ${leaks.length} kolom (${leaks.slice(0, 5).join(", ")}) — migrasi dihentikan`);
  plan.expected = expectedTotals(plan);
  return plan;
}

// ── Angka pembanding (dry-run & dicek ulang di SQL commit/sinkron) ──
export function proofSlotsDigest(plan) {
  const n = {};
  const rec = Object.fromEntries(plan.jskyOrders.map((j) => [j.order_id, j.legacy_record_id]));
  for (const p of plan.proofs) n[rec[p.order_id]] = (n[rec[p.order_id]] || 0) + 1;
  const s = Object.keys(n)
    .sort()
    .map((k) => `${k}:${n[k]}`)
    .join(",");
  return md5(s);
}
export function expectedTotals(plan) {
  const count = (arr, f) => arr.reduce((m, x) => ((m[f(x)] = (m[f(x)] || 0) + 1), m), {});
  const sumBy = (arr, f, g) => arr.reduce((m, x) => ((m[f(x)] = round2((m[f(x)] || 0) + g(x))), m), {});
  return {
    orders: plan.orders.length,
    jsky_orders: plan.jskyOrders.length,
    orders_by_status: count(plan.orders, (o) => o.status),
    queue_by_status: count(plan.jskyOrders, (j) => j.queue_status),
    running: plan.jskyOrders.filter((j) => j.queue_status === "running").length,
    sum_price_idr: round2(plan.orders.reduce((a, o) => a + Number(o.total_idr), 0)),
    sum_worker_cost: round2(plan.jskyOrders.reduce((a, j) => a + (Number(j.worker_cost_snap) || 0), 0)),
    omzet_idr: round2(plan.orders.filter((o) => o.paid_at && !o.refunded_at && o.status !== "cancelled").reduce((a, o) => a + Number(o.total_idr), 0)),
    proofs: plan.proofs.length,
    proofs_bonus: plan.proofs.filter((p) => p.is_bonus).length,
    proofs_by_worker: count(plan.proofs, (p) => p.worker_name),
    proof_slots_md5: proofSlotsDigest(plan),
    finance: plan.finance.length,
    finance_abs_idr: round2(plan.finance.reduce((a, f) => a + Math.abs(Number(f.amount_idr)), 0)),
    finance_by_worker_kind: sumBy(plan.finance, (f) => `${f.worker_name}|${f.kind}`, (f) => Math.abs(Number(f.amount_idr))),
  };
}

// ── Data model-baru (untuk payroll/slot) dari rencana ──
export function planModel(plan) {
  const ord = Object.fromEntries(plan.orders.map((o) => [o.id, o]));
  return {
    orders: plan.jskyOrders.map((j) => ({ ...j, paid: !!ord[j.order_id].paid_at, created_at: ord[j.order_id].created_at })),
    proofs: plan.proofs,
    finance: plan.finance,
    rates: Object.fromEntries(plan.rates.map((r) => [r.service, r.rate_idr])),
    others: plan.others,
  };
}

/** Payroll semua worker: fungsi lama atas snapshot vs fungsi baru atas model baru. */
export function payrollCompare(snap, model, workerNames) {
  const others = LG.otherServiceNames(snap.PriceList);
  const legacy = {};
  const neu = {};
  for (const w of workerNames) {
    legacy[w] = LG.getPayrollMonthlyJoki(w, snap, others);
    neu[w] = JL.payrollMonthly(w, model);
  }
  return { legacy, new: neu, diffs: JL.payrollDiff(legacy, neu) };
}

/** Slot per order: getSlotsForOrder lama (sheet) vs slot dari data baru. */
export function slotsCompare(snap, model) {
  const others = LG.otherServiceNames(snap.PriceList);
  const proofs = new Map();
  for (const p of model.proofs) (proofs.get(p.order_id) || proofs.set(p.order_id, []).get(p.order_id)).push(p);
  const bad = [];
  let filledOld = 0;
  for (const j of model.orders) {
    const rec = j.legacy_record_id;
    const pg = j.legacy_raw?.values?.PromoGift ?? JL.giftLabel(j.promo_gifts);
    const a = LG.slotSummary(LG.getSlotsForOrder(rec, j.product_label, snap.JOKI_PROOF, pg, others));
    const bRaw = JL.slotsForOrder(j, proofs.get(j.order_id) || [], model.others);
    const b = LG.slotSummary(bRaw);
    if (JSON.stringify(a) !== JSON.stringify(b)) bad.push({ record: rec, legacy: a, new: b });
    if (JL.allSlotsFilled(bRaw)) filledOld++;
  }
  return { orders: model.orders.length, mismatch: bad, all_filled: filledOld };
}

// ── Rekonsiliasi sheet → rencana (WAJIB selisih 0) ──
export function reconcile(snap, plan) {
  const res = [];
  const add = (name, want, got, note) => res.push({ name, want, got, diff: typeof want === "number" && typeof got === "number" ? round2(got - want) : JSON.stringify(want) === JSON.stringify(got) ? 0 : "≠", note: note || "" });
  const rows = [...(snap.JOKI_ORDERS || []).slice(1), ...(snap.Archive_JokiOrders || []).slice(1)].filter((r) => r && r.some((c) => str(c)));
  const c = (r, i) => str(r[i]);
  add("jumlah order (JOKI_ORDERS+Archive)", rows.length, plan.orders.length);
  const combo = {};
  rows.forEach((r) => {
    const k = `${c(r, 8)}×${c(r, 10)}`;
    combo[k] = (combo[k] || 0) + 1;
  });
  const ps = plan.expected.orders_by_status;
  add("Paid×Completed → done", combo["Paid×Completed"] || 0, ps.done || 0);
  add("Paid×Running/Pending → fulfilling", (combo["Paid×Running"] || 0) + (combo["Paid×Pending"] || 0), ps.fulfilling || 0);
  add("Cancelled (Paid+Unpaid) → cancelled", (combo["Paid×Cancelled"] || 0) + (combo["Unpaid×Cancelled"] || 0), ps.cancelled || 0);
  add("Unpaid×Waiting Payment → expired", combo["Unpaid×Waiting Payment"] || 0, ps.expired || 0);
  add("Running → antrean running", combo["Paid×Running"] || 0, plan.expected.running, "harus 36 di snapshot 14/12");
  add("REFUND → refunded_at", rows.filter((r) => c(r, 11) === "REFUND").length, plan.orders.filter((o) => o.refunded_at).length);
  add("Σ PriceIDR (Rp)", rows.reduce((a, r) => a + (LG.sheetNum(r[15]) || 0), 0), plan.expected.sum_price_idr);
  add("Σ WorkerCost (Rp)", rows.reduce((a, r) => a + (Number(r[19]) || 0), 0), plan.expected.sum_worker_cost);
  add("omzet Paid non-Cancelled non-REFUND (Rp)", rows.filter((r) => c(r, 8) === "Paid" && c(r, 10) !== "Cancelled" && c(r, 11) !== "REFUND").reduce((a, r) => a + (LG.sheetNum(r[15]) || 0), 0), plan.expected.omzet_idr);
  // Paid/Unpaid, USD, per worker, rating, promo, reorder (QC 14/12)
  add("Paid → paid_at terisi", rows.filter((r) => c(r, 8) === "Paid").length, plan.orders.filter((o) => o.paid_at).length);
  add("Unpaid → paid_at kosong", rows.filter((r) => c(r, 8) === "Unpaid").length, plan.orders.filter((o) => !o.paid_at).length);
  add("Σ PriceUSD", round2(rows.reduce((a, r) => a + (LG.sheetNum(r[16]) || 0), 0)), round2(plan.orders.reduce((a, o) => a + (Number(o.payment_meta?.usd) || 0), 0)));
  const perW = {};
  rows.forEach((r) => (perW[c(r, 9) || "(kosong)"] = (perW[c(r, 9) || "(kosong)"] || 0) + 1));
  const perW2 = {};
  plan.jskyOrders.forEach((j) => (perW2[j.worker_name || "(kosong)"] = (perW2[j.worker_name || "(kosong)"] || 0) + 1));
  add("order per worker", perW, perW2);
  const ratings = rows.map((r) => Number(c(r, 17))).filter((x) => x >= 1 && x <= 5);
  add("rating (jumlah order)", ratings.length, plan.jskyOrders.filter((j) => j.rating != null).length);
  add("rating (Σ bintang)", ratings.reduce((a, b) => a + b, 0), plan.jskyOrders.reduce((a, j) => a + (j.rating || 0), 0));
  add("feedback terisi", rows.filter((r) => c(r, 18)).length, plan.jskyOrders.filter((j) => j.feedback).length);
  const giftQty = (g) => String(g || "").split(/\s*\+\s*/).filter((x) => x.trim()).reduce((a, x) => a + (Number((x.match(/\s+x(\d+)\s*$/i) || [])[1]) || 1), 0);
  add("promo bonus (order)", rows.filter((r) => c(r, 25)).length, plan.jskyOrders.filter((j) => j.promo_gifts.length).length);
  add("promo bonus (Σ qty)", rows.reduce((a, r) => a + giftQty(c(r, 25)), 0), plan.jskyOrders.reduce((a, j) => a + j.promo_gifts.reduce((x, g) => x + g.qty, 0), 0));
  const recSet = new Set(rows.map((r) => c(r, 0)));
  const reo = rows.map((r) => (c(r, 13).match(/\[REORDER:([^\]]*)\]/) || [])[1]).filter((x) => x !== undefined);
  add("tag REORDER", reo.length, plan.jskyOrders.filter((j) => j.legacy_raw.tags.reorder).length);
  add("REORDER tertaut (record ada)", reo.filter((x) => recSet.has(x.trim())).length, plan.jskyOrders.filter((j) => j.reorder_of).length);
  // bukti foto
  const pr = (snap.JOKI_PROOF || []).slice(1).filter((r) => r && r.some((x) => str(x)));
  const recs = new Set(rows.map((r) => c(r, 0)));
  const photo = pr.filter((r) => c(r, 5) === "photo" && c(r, 3));
  const skipped = photo.filter((r) => !recs.has(c(r, 1))).length;
  add("foto JOKI_PROOF (Type=photo, ada Image) − yatim dilewati", photo.length - skipped, plan.proofs.length, `yatim dilewati ${skipped}`);
  add("foto BONUS:", photo.filter((r) => recs.has(c(r, 1)) && c(r, 6).startsWith("BONUS:")).length, plan.expected.proofs_bonus);
  const pw = {};
  photo.filter((r) => recs.has(c(r, 1))).forEach((r) => (pw[c(r, 2)] = (pw[c(r, 2)] || 0) + 1));
  add("foto per worker", pw, plan.expected.proofs_by_worker);
  // finance per worker per tipe
  const fw = {};
  (snap.JokiFinance || []).slice(1).filter((r) => r && str(r[0])).forEach((r) => {
    const k = `${c(r, 1)}|${c(r, 2).toLowerCase()}`;
    fw[k] = round2((fw[k] || 0) + Math.abs(Number(r[3]) || 0));
  });
  add("finance per worker×tipe (|Rp|)", fw, plan.expected.finance_by_worker_kind);
  const noteRecs = new Set(pr.filter((r) => c(r, 5) === "note" && c(r, 4) && recs.has(c(r, 1))).map((r) => c(r, 1)));
  add("order dengan catatan worker (worker_note)", noteRecs.size, plan.jskyOrders.filter((j) => j.worker_note).length);
  return res;
}

/** Ringkasan penuh untuk dry-run: rekonsiliasi + payroll + slot. Lempar bila ada selisih. */
export function verify(snap, plan) {
  const rec = reconcile(snap, plan);
  const model = planModel(plan);
  const names = plan.workers.map((w) => w.name);
  const pay = payrollCompare(snap, model, names);
  const slots = slotsCompare(snap, model);
  const bad = rec.filter((r) => r.diff !== 0);
  return { reconcile: rec, payroll: pay, slots, ok: !bad.length && !pay.diffs.length && !slots.mismatch.length };
}

export function chunk(arr, size = 300) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Payload staging / sinkron per jenis (tanpa kolom bantu JS). */
export function stagePayload(plan) {
  const strip = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
  return {
    workers: plan.workers.map((w) => strip(w, ["legacy_status"])),
    orders: plan.orders,
    jsky_orders: plan.jskyOrders,
    proofs: plan.proofs.map((p) => strip(p, ["record"])),
    finance: plan.finance,
    rates: plan.rates,
    promo_rules: plan.promoRules,
    products: plan.products,
    expected: [plan.expected],
  };
}
