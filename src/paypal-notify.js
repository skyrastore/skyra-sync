// ═══════════════════════════════════════════════════════════
// POST /paypal/notify — auto-konfirmasi PayPal dari notifikasi HP owner.
//
// Pola sama dengan /gopay/notify (gopay-notify.js): MacroDroid di HP owner
// meneruskan notifikasi aplikasi PayPal ke sini. Contoh notif asli:
//   title: "Anda menerima $15,03 USD"     (EN: "You received $15.03 USD")
//   text:  "dari <nama pengirim>"          (EN: "from <name>")
//
// Aturan aman:
//   - Auth: header X-Skyra-Key == env PAYPAL_NOTIFY_SECRET (constant-time).
//     Env kosong → endpoint mati (503).
//   - Hanya notif UANG MASUK (USD) dari aplikasi PayPal; notif lain diabaikan.
//   - Konfirmasi HANYA bila nominal USD sama persis (sen) dengan tepat 1 tagihan
//     PayPal berstatus pending_payment yang belum kedaluwarsa. Order tunggal =
//     payment_meta.usd_total; keranjang = payment_meta.cart.usd_total di baris
//     pertama (fee PayPal dihitung sekali per keranjang).
//   - Konfirmasi lewat runOrderAction("confirm_paid") — jalur yang sama dengan
//     tombol panel: legacyGuard, guard status, keranjang (cascade), voucher,
//     audit, notifyPaid, pembelian supplier, push Sheet.
//   - 0 atau >1 cocok → tidak ada aksi, owner dapat Telegram (nominal, pengirim,
//     kode order kandidat).
//   - Dedup: kunci = nominal + pengirim + posted_at (atau tanpa waktu bila
//     MacroDroid tidak mengirim waktu). Di memori 30 menit + persisten: setelah
//     konfirmasi, kunci disimpan di payment_meta.paypal_notify order itu, jadi
//     notif yang sama setelah restart pm2 tetap tidak diproses dua kali.
//     Tanpa tabel/migrasi baru.
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import { parseBody } from "./gopay-notify.js";
import { cartSchemaState } from "./cart.js";

const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_PER_MIN = 30;
const DEDUP_TTL_MS = 30 * 60 * 1000;
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
const PENDING_MAX_AGE_MS = (Number(process.env.ORDER_EXPIRY_HOURS) || 24) * 60 * 60 * 1000;
const RECENT_PAID_MS = 15 * 60 * 1000;
const NEAR_CENTS = 100; // ±$1 untuk daftar kandidat di alert
const PAID_STATES = ["paid", "fulfilling", "done"];

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
export const fmtUsdCents = (c) => "$" + (Number(c) / 100).toFixed(2);

// ── Parser ──────────────────────────────────────────────────
const APP_NAME_RE = /^paypal( business)?$/i;
const APP_PKG_RE = /^com\.paypal\.[a-z0-9_.]+$/i;
const VERB_RE = /^(anda(\s+telah)?\s+menerima|you(\s+have|'ve|’ve)?\s+received)\s+/i;
// Nominal harus langsung setelah kata kerja ("Anda menerima $15,03 USD").
const RECEIVED_RE = /^(anda(\s+telah)?\s+menerima|you(\s+have|'ve|’ve)?\s+received)\s+\$/i;
// Kata yang berarti bukan uang masuk yang bisa dipakai (permintaan, refund, ditahan) → tidak dikonfirmasi otomatis.
const NOT_PAYMENT_RE = /(permintaan|request|pengembalian|dikembalikan|refund|ditahan|tertahan|on hold|hold|pending|tertunda|penarikan)/i;
const AMOUNT_RE = /\$\s?([0-9][0-9.,]*)\s*([A-Z]{3})?/;
const SENDER_RE = /^(dari|from)\s+(.+)$/i;

export function paypalAppAllowed(app) {
  const a = String(app || "").trim();
  return !!a && (APP_NAME_RE.test(a) || APP_PKG_RE.test(a));
}

// "$15,03" / "$15.03" / "$1.234,50" / "$1,234.50" / "$15" → sen (integer) atau null.
// Pemisah terakhir diikuti tepat 2 digit = desimal; selain itu pemisah ribuan.
export function parseUsdCents(s) {
  const m = String(s || "").match(AMOUNT_RE);
  if (!m) return null;
  const raw = m[1].replace(/[.,]+$/, "");
  let intPart = raw;
  let dec = "00";
  const d = raw.match(/^(.*)[.,](\d{2})$/);
  if (d) { intPart = d[1]; dec = d[2]; }
  if (intPart === "") return null;
  if (/[.,]/.test(intPart)) {
    // Ribuan: satu jenis pemisah, kelompok 3 digit, dan bukan pemisah yang sama dengan desimal.
    const seps = new Set(intPart.match(/[.,]/g));
    if (seps.size !== 1) return null;
    const sep = [...seps][0];
    if (d && raw.charAt(raw.length - 3) === sep) return null;
    if (!new RegExp(`^\\d{1,3}(\\${sep}\\d{3})+$`).test(intPart)) return null;
    intPart = intPart.replace(/[.,]/g, "");
  }
  if (!/^\d+$/.test(intPart)) return null;
  const cents = Number(intPart) * 100 + Number(dec);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

// Return { kind: "payment", cents, sender } | { kind: "ignore", reason } | { kind: "unparsed", reason }
export function parsePaypalNotif({ title = "", text = "", app = "" } = {}) {
  const t = String(title || "").trim();
  const b = String(text || "").trim();
  if (!t && !b) return { kind: "ignore", reason: "empty" };
  if (!paypalAppAllowed(app)) return { kind: "ignore", reason: "app not PayPal" };
  // Beberapa versi MacroDroid menggabungkan judul + teks; terima keduanya.
  const head = VERB_RE.test(t) ? t : VERB_RE.test(b) ? b.split(/\r?\n/)[0].trim() : "";
  if (!head) {
    if (NOT_PAYMENT_RE.test(`${t}\n${b}`) && /(menerima|received)/i.test(`${t}\n${b}`)) return { kind: "unparsed", reason: "not a plain payment" };
    return { kind: "ignore", reason: "not a money-received notification" };
  }
  if (NOT_PAYMENT_RE.test(`${t}\n${b}`) || !RECEIVED_RE.test(head)) return { kind: "unparsed", reason: "not a plain payment" };
  const cur = head.match(AMOUNT_RE);
  if (!cur) return { kind: "unparsed", reason: "amount not found" };
  if (cur[2] !== "USD") return { kind: "unparsed", reason: `currency ${cur[2] || "tidak tertulis"}` };
  const cents = parseUsdCents(head);
  if (!cents) return { kind: "unparsed", reason: "amount not readable" };
  const lines = [b, ...b.split(/\r?\n/)].map((x) => x.trim());
  const sm = lines.map((x) => x.match(SENDER_RE)).find(Boolean);
  const sender = sm ? sm[2].replace(/[.\s]+$/, "").slice(0, 100) : "";
  return { kind: "payment", cents, sender };
}

// ── Tagihan PayPal (murni) ──────────────────────────────────
const toCents = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};

// Baris orders → tagihan. Keranjang: nominal dari payment_meta.cart.usd_total (baris pertama).
export function billFromRow(row) {
  const isCart = !!row?.cart_id;
  const meta = row?.payment_meta || {};
  const cents = toCents(isCart ? meta.cart?.usd_total : meta.usd_total);
  return {
    ...row,
    cents,
    cart_lines: isCart ? Number(row.cart_size) || 1 : 0,
    notify_key: meta.paypal_notify?.key || null,
  };
}

const isPendingLive = (b, now) =>
  b.status === "pending_payment" && now - Date.parse(b.created_at) <= PENDING_MAX_AGE_MS;

// { action: "confirm", order } | { action: "duplicate", order, others } | { action: "already", order }
// | { action: "ambiguous", candidates } | { action: "none", candidates }
export function decidePaypalMatch(bills, cents, key, now = Date.now()) {
  const list = Array.isArray(bills) ? bills : [];
  const dup = key ? list.find((b) => b.notify_key === key) : null;
  const exactPending = list.filter((b) => b.cents === cents && isPendingLive(b, now));
  if (dup) return { action: "duplicate", order: dup, others: exactPending };
  const recentPaid = list.find(
    (b) => b.cents === cents && PAID_STATES.includes(b.status) && b.paid_at && now - Date.parse(b.paid_at) <= RECENT_PAID_MS,
  );
  // Nominal sama baru saja dibayar → notif ini bisa kiriman ulang; jangan pakai untuk order lain.
  if (recentPaid && exactPending.length) return { action: "ambiguous", candidates: [...exactPending, recentPaid] };
  // Top-up saldo PayPal yang menunggu dengan nominal sama → bisa jadi uang untuk top-up itu.
  const topupClash = list.filter((b) => b.kind === "topup" && b.cents === cents && isPendingLive(b, now));
  if (topupClash.length && exactPending.length) return { action: "ambiguous", candidates: [...exactPending, ...topupClash] };
  const pendingOrders = exactPending.filter((b) => b.kind !== "topup");
  if (pendingOrders.length === 1 && exactPending.length === 1) return { action: "confirm", order: pendingOrders[0] };
  if (exactPending.length > 1) return { action: "ambiguous", candidates: exactPending };
  if (exactPending.length === 1) return { action: "none", candidates: exactPending }; // hanya top-up: konfirmasi manual
  if (recentPaid) return { action: "already", order: recentPaid };
  const candidates = list.filter(
    (b) => b.cents != null && (
      (b.cents === cents && b.status === "expired") ||
      (isPendingLive(b, now) && Math.abs(b.cents - cents) <= NEAR_CENTS)
    ),
  );
  return { action: "none", candidates };
}

export function dedupKey(cents, sender, postedAt) {
  return crypto.createHash("sha256").update(`paypal\n${cents}\n${String(sender || "").toLowerCase()}\n${String(postedAt || "").trim()}`).digest("hex");
}

// ── Akses DB ────────────────────────────────────────────────
export function makePaypalStore(db) {
  return {
    async loadBills(now = Date.now()) {
      const since = new Date(now - LOOKBACK_MS).toISOString();
      const cols = "id, order_code, status, created_at, paid_at, custom_data, payment_meta";
      const base = (c) =>
        db.from("orders").select(c).eq("payment_method", "paypal")
          .in("status", ["pending_payment", "expired", ...PAID_STATES])
          .gte("created_at", since).limit(300);
      const state = await cartSchemaState(db);
      if (state === "unknown") throw new Error("cek kolom cart gagal");
      // Top-up saldo PayPal yang menunggu: hanya untuk deteksi bentrok nominal, tidak pernah dikonfirmasi otomatis.
      async function loadTopups(sinceIso) {
        const { data, error } = await db.from("wallet_topups").select("midtrans_order_id, status, created_at, payment_meta")
          .eq("payment_method", "paypal").eq("status", "pending").gte("created_at", sinceIso).limit(100);
        if (error) throw new Error(error.message);
        return (data || []).map((r) => ({
          kind: "topup", id: null, order_code: `top-up ${r.midtrans_order_id || "?"}`,
          status: "pending_payment", created_at: r.created_at, cents: toCents(r.payment_meta?.usd_total), cart_lines: 0, notify_key: null,
        }));
      }
      if (state === "missing") {
        const { data, error } = await base(cols);
        if (error) throw new Error(error.message);
        return [...(data || []).map(billFromRow), ...(await loadTopups(since))];
      }
      const withCart = `${cols}, cart_id, cart_index, cart_size, cart_code`;
      const [singles, carts] = await Promise.all([base(withCart).is("cart_id", null), base(withCart).eq("cart_index", 1)]);
      const err = singles?.error || carts?.error;
      if (err) throw new Error(err.message);
      const bills = [...(singles.data || []), ...(carts.data || [])].map(billFromRow);
      return [...bills, ...(await loadTopups(since))];
    },
    // Simpan kunci notif di order yang dikonfirmasi (baris pertama untuk keranjang).
    async markNotified(orderId, mark) {
      const { data, error } = await db.from("orders").select("payment_meta").eq("id", orderId).maybeSingle();
      if (error || !data) throw new Error(error?.message || "order tidak ditemukan");
      const { error: upErr } = await db.from("orders").update({ payment_meta: { ...(data.payment_meta || {}), paypal_notify: mark } }).eq("id", orderId);
      if (upErr) throw new Error(upErr.message);
    },
  };
}

// ── Guards (in-memory) ──────────────────────────────────────
const seen = new Map();
const hits = [];

function rateLimited(now = Date.now()) {
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= RATE_LIMIT_PER_MIN) return true;
  hits.push(now);
  return false;
}

function seenRecently(key, now = Date.now()) {
  for (const [k, t] of seen) if (now - t > DEDUP_TTL_MS) seen.delete(k);
  return seen.has(key);
}
const remember = (key, now = Date.now()) => seen.set(key, now);

export function _resetPaypalGuardsForTest() {
  seen.clear();
  hits.length = 0;
}

function keyOk(req) {
  const secret = process.env.PAYPAL_NOTIFY_SECRET || "";
  const got = String(req.headers["x-skyra-key"] || "");
  const a = crypto.createHash("sha256").update(secret).digest();
  const b = crypto.createHash("sha256").update(got).digest();
  return got.length > 0 && crypto.timingSafeEqual(a, b);
}

function readLimited(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error("too large"), { code: 413 })); req.destroy?.(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const cartTag = (o) => (o?.cart_id ? ` (keranjang ${o.cart_lines || "?"} item)` : "");
const codesOf = (list) => list.slice(0, 5).map((o) => `<code>${esc(o.order_code)}</code> ${fmtUsdCents(o.cents)}${o.status === "expired" ? " (kedaluwarsa)" : ""}${esc(cartTag(o))}`).join(", ");

// ── Handler ─────────────────────────────────────────────────
// deps: { store: { loadBills, markNotified }, confirmPaid(id, actor), notifyAdmin(text), respond }
export function makePaypalNotifyHandler(deps) {
  const { store, confirmPaid, notifyAdmin, respond } = deps;
  const alert = (text) => Promise.resolve(notifyAdmin(text)).catch((e) => console.warn("[paypal] notifyAdmin failed:", e?.message || e));

  return async function handlePaypalNotify(req, res) {
    if (!process.env.PAYPAL_NOTIFY_SECRET) return respond(res, 503, { ok: false, matched: false, message: "disabled" });
    if (!keyOk(req)) {
      console.warn("[paypal] rejected: bad key");
      return respond(res, 401, { ok: false, matched: false, message: "unauthorized" });
    }
    if (rateLimited()) return respond(res, 429, { ok: false, matched: false, message: "rate limited" });

    let raw;
    try { raw = await readLimited(req); } catch (e) {
      return respond(res, e?.code === 413 ? 413 : 400, { ok: false, matched: false, message: "bad body" });
    }
    const n = parseBody(raw, req.headers["content-type"]);
    if (!n) return respond(res, 400, { ok: false, matched: false, message: "bad body" });

    const parsed = parsePaypalNotif(n);
    if (parsed.kind === "ignore") {
      console.log(`[paypal] ignored: ${parsed.reason}`);
      return respond(res, 200, { ok: true, matched: false, ignored: true, reason: parsed.reason });
    }
    if (parsed.kind === "unparsed") {
      await alert(`💵 Ada notif PayPal uang masuk tapi nominalnya tidak terbaca, cek manual.\n<i>${esc(n.title)} · ${esc(n.text)}</i>`);
      return respond(res, 200, { ok: true, matched: false, reason: parsed.reason });
    }

    const { cents, sender } = parsed;
    const who = sender ? ` dari <b>${esc(sender)}</b>` : "";
    const key = dedupKey(cents, sender, n.posted_at);
    const repeat = seenRecently(key);

    let bills;
    try {
      bills = await store.loadBills();
    } catch (e) {
      console.error("[paypal] lookup failed:", e?.message || e);
      await alert(`💵 Uang masuk <b>${fmtUsdCents(cents)}</b> via PayPal${who}, tapi sistem gagal mencari order. Cek manual.`);
      return respond(res, 200, { ok: false, matched: false, message: "lookup failed" });
    }

    if (repeat) {
      const pendingSame = bills.filter((b) => b.cents === cents && b.status === "pending_payment");
      console.log("[paypal] duplicate notification ignored (memory)");
      if (pendingSame.length) {
        await alert(`💵 Notif PayPal <b>${fmtUsdCents(cents)}</b>${who} sama dengan notif beberapa menit lalu, jadi dianggap kiriman ulang dan tidak dikonfirmasi. Ada yang menunggu bayar dengan nominal sama: ${codesOf(pendingSame)}. Kalau ini pembayaran baru, konfirmasi manual dari panel admin.`);
      }
      return respond(res, 200, { ok: true, matched: false, duplicate: true });
    }
    remember(key);
    const d = decidePaypalMatch(bills, cents, key);
    if (d.action === "duplicate") {
      console.log(`[paypal] ${fmtUsdCents(cents)} notif sama sudah pernah cocok (${d.order.order_code}), diabaikan`);
      if (d.others.length) {
        await alert(`💵 Notif PayPal <b>${fmtUsdCents(cents)}</b>${who} dianggap kiriman ulang (${esc(d.order.order_code)}), tapi ada order lain yang menunggu bayar dengan nominal sama: ${codesOf(d.others)}. Kalau ini pembayaran baru, konfirmasi manual dari panel admin.`);
      }
      return respond(res, 200, { ok: true, matched: false, duplicate: true, already: d.order.order_code });
    }
    if (d.action === "already") {
      console.log(`[paypal] ${fmtUsdCents(cents)} sudah dikonfirmasi (${d.order.order_code}), notif diabaikan`);
      await alert(`ℹ️ Notif PayPal <b>${fmtUsdCents(cents)}</b>${who}: order dengan nominal ini (<code>${esc(d.order.order_code)}</code>) sudah dibayar beberapa menit lalu, notif diabaikan. Kalau ini pembayaran baru, cek manual.`);
      return respond(res, 200, { ok: true, matched: false, already: d.order.order_code });
    }
    if (d.action === "ambiguous") {
      await alert(`💵 Uang masuk <b>${fmtUsdCents(cents)}</b> via PayPal${who}: ${d.candidates.length} order cocok (ambigu), tidak dikonfirmasi otomatis. Kandidat: ${codesOf(d.candidates)}. Konfirmasi manual dari panel admin.`);
      return respond(res, 200, { ok: true, matched: false, candidates: d.candidates.length });
    }
    if (d.action === "none") {
      const list = d.candidates.length ? ` Kandidat terdekat: ${codesOf(d.candidates)}.` : " Tidak ada order PayPal web yang mirip (order WA/manual, top-up saldo, atau Heart/Joki?).";
      await alert(`💵 Uang masuk <b>${fmtUsdCents(cents)}</b> via PayPal${who}: tidak cocok persis dengan order yang menunggu bayar.${list} Cek manual.`);
      return respond(res, 200, { ok: true, matched: false, candidates: d.candidates.length });
    }

    const order = d.order;
    const result = await confirmPaid(order.id, { user_id: null, label: "auto-paypal", source: "auto_paypal" });
    if (!result?.ok) {
      await alert(`💵 Uang masuk <b>${fmtUsdCents(cents)}</b> via PayPal${who} cocok dengan <code>${esc(order.order_code)}</code>${esc(cartTag(order))} tapi gagal dikonfirmasi (${esc(result?.message || "error")}). Cek manual.`);
      return respond(res, 200, { ok: false, matched: true, order_code: order.order_code, message: result?.message });
    }
    if (/sudah dibayar/i.test(String(result?.message || ""))) {
      await alert(`ℹ️ Uang masuk <b>${fmtUsdCents(cents)}</b> via PayPal${who} cocok dengan <code>${esc(order.order_code)}</code>, tapi order itu sudah dikonfirmasi admin lebih dulu. Tidak ada yang diubah.`);
      return respond(res, 200, { ok: true, matched: true, already: order.order_code });
    }
    try {
      await store.markNotified(order.id, { key, sender: sender || null, usd: cents / 100, at: new Date().toISOString() });
    } catch (e) {
      console.warn(`[paypal] simpan kunci notif ${order.order_code} gagal:`, e?.message || e);
    }
    await alert(`✅ Auto-konfirmasi PayPal <b>${fmtUsdCents(cents)}</b>${who} → <code>${esc(order.order_code)}</code>${esc(cartTag(order))}`);
    console.log(`[paypal] auto-confirmed ${order.order_code} (${fmtUsdCents(cents)})`);
    return respond(res, 200, { ok: true, matched: true, order_code: order.order_code });
  };
}
