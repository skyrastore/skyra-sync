// ═══════════════════════════════════════════════════════════
// POST /gopay/notify — auto-konfirmasi QRIS GoPay dari notifikasi HP owner.
//
// HP Android owner (MacroDroid) meneruskan notifikasi aplikasi GoPay
// Merchant ke sini. Contoh notif asli:
//   title: "Pembayaran QRIS statis diterima"
//   text:  "Rp 25.000 di Skyra Store, Sidoarjo."
//
// Aturan aman:
//   - Auth: header X-Skyra-Key == env GOPAY_NOTIFY_SECRET (constant-time).
//     Env kosong → endpoint mati (503).
//   - Hanya notif PEMBAYARAN MASUK ke toko kita yang diproses; notif lain
//     (pencairan, penarikan, refund, promo) diabaikan diam-diam.
//   - Konfirmasi HANYA bila nominal sama persis dengan tepat 1 order
//     qris_gopay (pending_payment, atau expired ≤ 24 jam). Selain itu tidak
//     ada yang dikonfirmasi; owner dapat alert Telegram untuk cek manual.
//   - Konfirmasi lewat ORDER_ACTIONS.confirm_paid (logika sama dengan panel
//     dan bot): guard status, voucher, audit log, notifyPaid, push Sheet.
//   - Dedup: notif identik (MacroDroid bisa kirim ulang) diproses sekali.
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";

const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_PER_MIN = 30;
const DEDUP_TTL_MS = 30 * 60 * 1000;
const EXPIRED_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RECENT_CONFIRM_MS = 15 * 60 * 1000;

const fmtIDR = (n) => "Rp" + Number(n || 0).toLocaleString("id-ID");
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

function storeName() {
  return (process.env.GOPAY_STORE_NAME || "Skyra Store").trim().toLowerCase();
}

// ── Parser ──────────────────────────────────────────────────
// Return { kind: "payment", amount } | { kind: "ignore", reason } | { kind: "unparsed", reason }
const NEGATIVE_RE = /(pencairan|penarikan|tarik dana|withdraw|refund|pengembalian|dikembalikan|gagal|failed|dibatalkan|batal|promo|cashback|tagihan dibuat|menunggu)/i;
const POSITIVE_RE = /(diterima|masuk|received|berhasil dibayar|pembayaran berhasil)/i;

export function parseAmountIDR(s) {
  // "Rp 25.000", "Rp25.000", "Rp 217.652,00", "IDR 217,652"? (koma ribuan tidak dipakai GoPay; tolak ambigu)
  const m = String(s || "").match(/(?:Rp|IDR)\s?([0-9][0-9.]*)(,[0-9]{1,2})?/i);
  if (!m) return null;
  const intPart = m[1];
  // Titik hanya boleh sebagai pemisah ribuan: 1-3 digit lalu grup 3 digit.
  if (!/^\d{1,3}(\.\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) return null;
  const dec = m[2] ? m[2].slice(1) : "";
  if (dec && Number(dec) !== 0) return null; // ada sen ≠ 0 → bukan nominal kita
  const n = Number(intPart.replace(/\./g, ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseGopayNotif({ title = "", text = "" } = {}) {
  const t = String(title || "").trim();
  const b = String(text || "").trim();
  const all = `${t} ${b}`;
  if (!t && !b) return { kind: "ignore", reason: "empty" };
  if (NEGATIVE_RE.test(all)) return { kind: "ignore", reason: "not a payment-in notification" };
  if (!POSITIVE_RE.test(all)) return { kind: "ignore", reason: "no payment-received keyword" };
  if (!all.toLowerCase().includes(storeName())) return { kind: "ignore", reason: "store name not found" };
  const amount = parseAmountIDR(b) ?? parseAmountIDR(t);
  if (!amount) return { kind: "unparsed", reason: "amount not found" };
  return { kind: "payment", amount };
}

// ── Body parsing ────────────────────────────────────────────
export function parseBody(raw, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  let obj = null;
  if (ct.includes("application/x-www-form-urlencoded")) {
    obj = Object.fromEntries(new URLSearchParams(raw));
  } else {
    try { obj = JSON.parse(raw); } catch {
      // MacroDroid kadang mengirim teks mentah; coba form, lalu anggap seluruhnya teks.
      const p = new URLSearchParams(raw);
      obj = p.has("text") || p.has("title") ? Object.fromEntries(p) : { text: raw };
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const pick = (...keys) => {
    for (const k of keys) if (obj[k] != null && String(obj[k]).trim()) return String(obj[k]).slice(0, 500);
    return "";
  };
  return {
    title: pick("title", "notification_title", "not_title"),
    text: pick("text", "notification", "notification_text", "body", "message", "not_text"),
    app: pick("app", "app_name", "package"),
    posted_at: pick("posted_at", "time", "timestamp"),
  };
}

// ── Guards (in-memory) ──────────────────────────────────────
const seen = new Map(); // dedup key → ms
const hits = []; // timestamps for rate limit

function rateLimited(now = Date.now()) {
  while (hits.length && now - hits[0] > 60_000) hits.shift();
  if (hits.length >= RATE_LIMIT_PER_MIN) return true;
  hits.push(now);
  return false;
}

function dedupKey(n) {
  // posted_at dari MacroDroid bila ada; kalau tidak, bucket per menit.
  const when = n.posted_at || String(Math.floor(Date.now() / 60_000));
  return crypto.createHash("sha256").update(`${n.title}\n${n.text}\n${when}`).digest("hex");
}

function firstTime(key, now = Date.now()) {
  for (const [k, t] of seen) if (now - t > DEDUP_TTL_MS) seen.delete(k);
  if (seen.has(key)) return false;
  seen.set(key, now);
  return true;
}

export function _resetGuardsForTest() {
  seen.clear();
  hits.length = 0;
}

function keyOk(req) {
  const secret = process.env.GOPAY_NOTIFY_SECRET || "";
  const got = String(req.headers["x-skyra-key"] || "");
  const a = crypto.createHash("sha256").update(secret).digest();
  const b = crypto.createHash("sha256").update(got).digest();
  return got.length > 0 && crypto.timingSafeEqual(a, b);
}

// ── Handler ─────────────────────────────────────────────────
// deps: { supabase, confirmPaid(id, extra, actor), notifyAdmin(text), readBody, respond }
export function makeGopayNotifyHandler(deps) {
  const { supabase, confirmPaid, notifyAdmin, respond } = deps;
  const alert = (text) => Promise.resolve(notifyAdmin(text)).catch((e) => console.warn("[gopay] notifyAdmin failed:", e?.message || e));

  async function readLimited(req) {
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

  return async function handleGopayNotify(req, res) {
    if (!process.env.GOPAY_NOTIFY_SECRET) return respond(res, 503, { ok: false, matched: false, message: "disabled" });
    if (!keyOk(req)) {
      console.warn("[gopay] rejected: bad key");
      return respond(res, 401, { ok: false, matched: false, message: "unauthorized" });
    }
    if (rateLimited()) return respond(res, 429, { ok: false, matched: false, message: "rate limited" });

    let raw;
    try { raw = await readLimited(req); } catch (e) {
      return respond(res, e?.code === 413 ? 413 : 400, { ok: false, matched: false, message: "bad body" });
    }
    const n = parseBody(raw, req.headers["content-type"]);
    if (!n) return respond(res, 400, { ok: false, matched: false, message: "bad body" });

    const parsed = parseGopayNotif(n);
    if (parsed.kind === "ignore") {
      console.log(`[gopay] ignored: ${parsed.reason}`);
      return respond(res, 200, { ok: true, matched: false, ignored: true, reason: parsed.reason });
    }
    if (!firstTime(dedupKey(n))) {
      console.log("[gopay] duplicate notification ignored");
      return respond(res, 200, { ok: true, matched: false, duplicate: true });
    }
    if (parsed.kind === "unparsed") {
      await alert(`💰 Ada notif pembayaran QRIS GoPay tapi nominalnya tidak terbaca — cek manual.\n<i>${esc(n.title)} · ${esc(n.text)}</i>`);
      return respond(res, 200, { ok: true, matched: false, reason: parsed.reason });
    }

    const amount = parsed.amount;
    const since = new Date(Date.now() - EXPIRED_LOOKBACK_MS).toISOString();
    const { data: rows, error } = await supabase
      .from("orders")
      .select("id, order_code, status, total_idr, created_at, custom_data")
      .eq("payment_method", "qris_gopay")
      .eq("total_idr", amount)
      .or(`status.eq.pending_payment,and(status.eq.expired,created_at.gte.${since})`)
      .limit(5);
    if (error) {
      console.error("[gopay] lookup failed:", error.message);
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — sistem gagal mencari order, cek manual.`);
      return respond(res, 200, { ok: false, matched: false, message: "lookup failed" });
    }
    const candidates = (rows || []).filter((r) => Number(r.total_idr) === amount);

    if (candidates.length !== 1) {
      if (candidates.length === 0) {
        // Notif telat/ganda untuk order yang barusan sudah dikonfirmasi → diam.
        const recent = new Date(Date.now() - RECENT_CONFIRM_MS).toISOString();
        const { data: done } = await supabase
          .from("orders")
          .select("order_code")
          .eq("payment_method", "qris_gopay")
          .eq("total_idr", amount)
          .in("status", ["paid", "fulfilling", "done"])
          .gte("paid_at", recent)
          .limit(1);
        if (done && done.length) {
          console.log(`[gopay] ${amount} already confirmed (${done[0].order_code}), notif ignored`);
          return respond(res, 200, { ok: true, matched: false, already: done[0].order_code });
        }
      }
      const why = candidates.length === 0 ? "tidak ada order yang cocok" : `${candidates.length} order cocok (ambigu)`;
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — tidak cocok otomatis (${why}), cek manual.`);
      return respond(res, 200, { ok: true, matched: false, candidates: candidates.length });
    }

    const order = candidates[0];
    const result = await confirmPaid(order.id, {}, { user_id: null, label: "auto-gopay", source: "auto_gopay" });
    if (!result?.ok) {
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> cocok dengan <code>${esc(order.order_code)}</code> tapi gagal dikonfirmasi (${esc(result?.message || "error")}) — cek manual.`);
      return respond(res, 200, { ok: false, matched: true, order_code: order.order_code, message: result?.message });
    }
    const name = order.custom_data?.buyer_name || order.custom_data?.nickname || order.custom_data?.username || "";
    await alert(`✅ Auto-konfirmasi QRIS GoPay <b>${fmtIDR(amount)}</b> → <code>${esc(order.order_code)}</code>${name ? " " + esc(name) : ""}`);
    console.log(`[gopay] auto-confirmed ${order.order_code} (${amount})`);
    return respond(res, 200, { ok: true, matched: true, order_code: order.order_code });
  };
}
