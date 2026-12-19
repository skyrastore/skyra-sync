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
//     qris_gopay berstatus pending_payment. Order expired (≤ 24 jam) yang
//     nominalnya cocok TIDAK dikonfirmasi otomatis (audit 16/12): owner dapat
//     alert berisi kode order untuk konfirmasi manual dari panel admin.
//     Sama untuk order yang DIBATALKAN PEMBELI saat belum dibayar (≤ 24 jam, H2 17/12):
//     tidak dikonfirmasi otomatis, alert menyebut kode ordernya.
//     Selain itu tidak ada yang dikonfirmasi; owner dapat alert untuk cek manual.
//   - Konfirmasi lewat ORDER_ACTIONS.confirm_paid (logika sama dengan panel
//     dan bot): guard status, voucher, audit log, notifyPaid, push Sheet.
//   - Dedup: notif identik (MacroDroid bisa kirim ulang) diproses sekali.
//     Di memori (30 menit) + persisten: mutasi dengan nominal & posted_at
//     yang sama dan sudah tercatat 'matched' tidak dikonfirmasi lagi
//     (kolom gopay_mutations.posted_at, migrasi 2026121610; tanpa kolom itu
//     pengaman persisten dilewati dan perilaku lama tetap jalan).
//   - Keranjang (cart, 19/12): satu keranjang ditagih SEKALI sebesar cart_total_idr.
//     Nominal dicocokkan ke tagihan itu (baris pertama keranjang), TIDAK PERNAH ke
//     total_idr baris keranjang (itu hanya pecahan tagihan). Konfirmasi baris pertama
//     menandai seluruh keranjang (confirm_paid + trigger DB orders_cart_cascade).
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import { buyerCancelledUnpaid } from "./buyer-cancelled.js";
import { qrisPayable, cartLabel } from "./cart.js";

const MAX_BODY_BYTES = 4096;
const RATE_LIMIT_PER_MIN = 30;
const DEDUP_TTL_MS = 30 * 60 * 1000;
const EXPIRED_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RECENT_CONFIRM_MS = 15 * 60 * 1000;
// Jendela dedup persisten. Dibatasi karena format posted_at dari MacroDroid
// bisa saja hanya jam (berulang tiap hari).
const POSTED_DEDUP_LOOKBACK_MS = 12 * 60 * 60 * 1000;
const POSTED_AT_MAX = 100;

const fmtIDR = (n) => "Rp" + Number(n || 0).toLocaleString("id-ID");
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);


// ── Parser ──────────────────────────────────────────────────
// Return { kind: "payment", amount } | { kind: "ignore", reason } | { kind: "unparsed", reason }
// Ketat (QC 12/12): hanya notif dari aplikasi GoPay Merchant/GoBiz, judul persis
// "Pembayaran QRIS (statis|dinamis) diterima", teks diawali "Rp <nominal> di <toko>".
// Chat/SMS yang meniru teks notif ditolak karena app-nya bukan GoPay Merchant.
const TITLE_RE = /^Pembayaran QRIS( statis| dinamis)? diterima$/i;
const APP_NAME_RE = /^(gopay merchant|gobiz|gopay merchant app)$/i;
const APP_PKG_RE = /^com\.(gojek|gopay|gobiz)[a-z0-9_.]*$/i;

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

export function appAllowed(app) {
  const a = String(app || "").trim();
  if (!a) return false;
  return APP_NAME_RE.test(a) || APP_PKG_RE.test(a);
}

export function parseAmountIDR(s) {
  // "Rp 25.000", "Rp25.000", "Rp 217.652,00", "Rp 25.000." (titik di akhir kalimat dibuang)
  const m = String(s || "").match(/Rp\s?([0-9][0-9.]*)(,[0-9]{2})?/i);
  if (!m) return null;
  const intPart = m[1].replace(/\.+$/, "");
  if (!/^\d{1,3}(\.\d{3})*$/.test(intPart) && !/^\d+$/.test(intPart)) return null;
  const dec = m[2] ? m[2].slice(1) : "";
  if (dec && Number(dec) !== 0) return null;
  const n = Number(intPart.replace(/\./g, ""));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseGopayNotif({ title = "", text = "", app = "" } = {}) {
  const t = String(title || "").trim();
  const b = String(text || "").trim();
  if (!t && !b) return { kind: "ignore", reason: "empty" };
  if (!appAllowed(app)) return { kind: "ignore", reason: "app not GoPay Merchant" };
  if (!TITLE_RE.test(t)) return { kind: "ignore", reason: "title not a QRIS payment-received notification" };
  const store = (process.env.GOPAY_STORE_NAME || "Skyra Store").trim();
  const textRe = new RegExp(`^Rp ?[\\d.]+(,\\d{2})? di ${escapeRe(store)}\\b`, "i");
  if (!textRe.test(b)) return { kind: "ignore", reason: "text format/store mismatch" };
  const amount = parseAmountIDR(b);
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
    app: pick("app", "app_name", "package", "not_app_name", "notification_app_name", "not_app_package"),
    posted_at: pick("posted_at", "time", "timestamp"),
  };
}

// ── Keputusan pencocokan (murni, diuji di test/gopay-mutations.test.js) ──
// candidates = order qris_gopay dengan total sama persis (pending_payment atau expired ≤ 24 jam).
// Aturan "tepat 1 kandidat" tetap; yang dikonfirmasi otomatis HANYA pending_payment.
//   { action: "confirm", order }        tepat 1 kandidat, masih pending_payment
//   { action: "expired_alert", order }  tepat 1 kandidat tapi sudah expired → alert, konfirmasi manual
//   { action: "none" }                  tidak ada kandidat
//   { action: "ambiguous" }             lebih dari 1 kandidat
export function decideGopayMatch(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return { action: "none" };
  if (list.length > 1) return { action: "ambiguous" };
  const order = list[0];
  if (order.status === "pending_payment") return { action: "confirm", order };
  if (order.status === "expired") return { action: "expired_alert", order };
  return { action: "none" };
}

const postedAtOf = (n) => String(n?.posted_at || "").trim().slice(0, POSTED_AT_MAX);
// Error "kolom posted_at belum ada" (migrasi 2026121610 belum di-apply).
const isMissingPostedAt = (error) =>
  !!error && (error.code === "PGRST204" || error.code === "42703" || /posted_at/i.test(String(error.message || "")));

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

  async function nearMissOrders(amount, since) {
    const { data, error } = await qrisPayable(supabase, "order_code, total_idr, payment_meta", (q, col) =>
      q
        .gte(col, amount - 1000)
        .lte(col, amount + 1000)
        .or(`status.eq.pending_payment,and(status.eq.expired,created_at.gte.${since})`)
        .limit(10),
    );
    if (error || !data) return [];
    return data.filter((o) => {
      const base = Number(o.payment_meta?.base_total_idr ?? (Number(o.total_idr) - Number(o.payment_meta?.unique_code_idr || 0)));
      return Number.isFinite(base) && base <= amount && amount < base + 1000;
    });
  }

  // Order qris_gopay yang dibatalkan PEMBELI saat belum dibayar (≤ jendela yang sama dengan
  // order expired) dan total QRIS-nya sama persis dengan uang masuk. Batal oleh admin,
  // order yang pernah dibayar / di-refund tidak pernah masuk (buyer-cancelled.js).
  // Gagal baca → [] (alert "tidak cocok" seperti biasa).
  async function buyerCancelledMatches(amount, since) {
    try {
      const { data, error } = await supabase
        .from("orders")
        .select("id, order_code, status, total_idr, paid_at, refunded_at, created_at")
        .eq("payment_method", "qris_gopay")
        .eq("total_idr", amount)
        .eq("status", "cancelled")
        .gte("created_at", since)
        .limit(5);
      if (error || !data) return [];
      const out = [];
      for (const o of data) {
        if (Number(o.total_idr) === amount && (await buyerCancelledUnpaid(o, supabase))) out.push(o);
      }
      return out;
    } catch (e) {
      console.warn("[gopay] cek order batal-oleh-pembeli gagal:", e?.message || e);
      return [];
    }
  }

  // Catat SETIAP notif yang terbaca ke gopay_mutations (best-effort; gagal catat
  // tidak boleh menghentikan konfirmasi). Panel: Lainnya › Mutasi GoPay.
  async function logMutation(n, amount, result, extra = {}) {
    try {
      const row = {
        amount_idr: Number.isFinite(amount) ? amount : null,
        result,
        order_code: extra.order_code || null,
        candidates: extra.candidates || null,
        notif_title: String(n?.title || "").slice(0, 200),
        notif_text: String(n?.text || "").slice(0, 500),
      };
      const postedAt = postedAtOf(n);
      let { error } = await supabase.from("gopay_mutations").insert(postedAt ? { ...row, posted_at: postedAt } : row);
      // Kolom posted_at belum ada (migrasi belum di-apply) → catat tanpa kolom itu.
      if (error && postedAt && isMissingPostedAt(error)) ({ error } = await supabase.from("gopay_mutations").insert(row));
      if (error) console.warn("[gopay] catat mutasi gagal:", error.message);
    } catch (e) {
      console.warn("[gopay] catat mutasi gagal:", e?.message || e);
    }
  }

  // Dedup persisten (tahan restart pm2): notif dengan nominal + posted_at yang sama
  // sudah pernah tercatat 'matched' → kembalikan baris itu. Gagal baca / kolom belum
  // ada / notif tanpa posted_at → null (lanjut seperti biasa).
  async function matchedBefore(n, amount) {
    const postedAt = postedAtOf(n);
    if (!postedAt) return null;
    try {
      const since = new Date(Date.now() - POSTED_DEDUP_LOOKBACK_MS).toISOString();
      const { data, error } = await supabase
        .from("gopay_mutations")
        .select("order_code")
        .eq("amount_idr", amount)
        .eq("posted_at", postedAt)
        .eq("result", "matched")
        .gte("received_at", since)
        .limit(1);
      if (error) {
        if (!isMissingPostedAt(error)) console.warn("[gopay] cek dedup persisten gagal:", error.message);
        return null;
      }
      return data && data.length ? data[0] : null;
    } catch (e) {
      console.warn("[gopay] cek dedup persisten gagal:", e?.message || e);
      return null;
    }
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
      await logMutation(n, null, "unparsed");
      await alert(`💰 Ada notif pembayaran QRIS GoPay tapi nominalnya tidak terbaca — cek manual.\n<i>${esc(n.title)} · ${esc(n.text)}</i>`);
      return respond(res, 200, { ok: true, matched: false, reason: parsed.reason });
    }

    const amount = parsed.amount;
    const dup = await matchedBefore(n, amount);
    if (dup) {
      console.log(`[gopay] ${amount} posted_at sama sudah pernah cocok (${dup.order_code || "?"}), notif ulang diabaikan`);
      await logMutation(n, amount, "already", { order_code: dup.order_code || null });
      // QC 16/12: kalau posted_at ternyata kasar (mis. hanya jam:menit), notif ini bisa saja
      // pembayaran BARU. Jangan diam: bila ada order lain yang masih menunggu bayar dengan
      // nominal sama, kabari admin supaya dicek manual (tetap tidak dikonfirmasi otomatis).
      try {
        const { data: other } = await qrisPayable(supabase, "order_code", (q, col) =>
          q.eq("status", "pending_payment").eq(col, amount).limit(3),
        );
        const others = (other || []).map((o) => o.order_code).filter((c) => c && c !== dup.order_code);
        if (others.length) {
          await alert(`💰 Notif QRIS GoPay <b>Rp${Number(amount).toLocaleString("id-ID")}</b> dianggap kiriman ulang (${esc(dup.order_code || "?")}), tapi ada order lain yang masih menunggu bayar dengan nominal sama: <code>${esc(others.join(", "))}</code>. Cek mutasi GoPay; kalau memang pembayaran baru, konfirmasi manual dari panel admin.`);
        }
      } catch (e) {
        console.error("[gopay] cek order pending saat notif ulang gagal:", e?.message || e);
      }
      return respond(res, 200, { ok: true, matched: false, duplicate: true, already: dup.order_code || null });
    }
    const since = new Date(Date.now() - EXPIRED_LOOKBACK_MS).toISOString();
    // Tagihan QRIS bernominal sama persis: order tunggal (total_idr) + keranjang
    // (cart_total_idr, baris pertama). Lihat qrisPayable di cart.js.
    const { data: rows, error } = await qrisPayable(supabase, "id, order_code, status, total_idr, created_at, custom_data", (q, col) =>
      q
        .eq(col, amount)
        .or(`status.eq.pending_payment,and(status.eq.expired,created_at.gte.${since})`)
        .limit(5),
    );
    if (error) {
      console.error("[gopay] lookup failed:", error.message);
      await logMutation(n, amount, "lookup_failed");
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — sistem gagal mencari order, cek manual.`);
      return respond(res, 200, { ok: false, matched: false, message: "lookup failed" });
    }
    const candidates = (rows || []).filter((r) => Number(r.total_idr) === amount);
    const decision = decideGopayMatch(candidates);

    if (decision.action === "expired_alert") {
      // Order sudah expired: JANGAN konfirmasi otomatis (uang ini bisa saja milik
      // pembayaran lain). Owner memutuskan lewat panel (Lainnya › Mutasi GoPay atau
      // tombol Konfirmasi bayar di order) — jalur manual tetap menerima order expired.
      const o = decision.order;
      console.log(`[gopay] ${amount} cocok dengan ${o.order_code} tapi order sudah expired, tidak dikonfirmasi otomatis`);
      await logMutation(n, amount, "unmatched", { candidates: [{ order_code: o.order_code, total_idr: Number(o.total_idr), status: o.status }] });
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — nominalnya cocok dengan order <code>${esc(o.order_code)}</code>${esc(cartLabel(o))} yang sudah KEDALUWARSA, jadi tidak dikonfirmasi otomatis. Kalau pembayaran ini memang untuk order itu, konfirmasi manual dari panel admin (Lainnya › Mutasi GoPay).`);
      return respond(res, 200, { ok: true, matched: false, candidates: 1, expired: o.order_code });
    }

    if (decision.action !== "confirm") {
      if (decision.action === "none") {
        // Notif telat/ganda untuk order yang barusan sudah dikonfirmasi → diam.
        const recent = new Date(Date.now() - RECENT_CONFIRM_MS).toISOString();
        const { data: done } = await qrisPayable(supabase, "order_code", (q, col) =>
          q.eq(col, amount).in("status", ["paid", "fulfilling", "done"]).gte("paid_at", recent).limit(1),
        );
        if (done && done.length) {
          console.log(`[gopay] ${amount} already confirmed (${done[0].order_code}), notif ignored`);
          await logMutation(n, amount, "already", { order_code: done[0].order_code });
          return respond(res, 200, { ok: true, matched: false, already: done[0].order_code });
        }
        // H2: pembeli membatalkan order (belum dibayar) lalu tetap membayar QR yang tersimpan.
        // JANGAN konfirmasi otomatis; sebut ordernya supaya owner bisa konfirmasi manual
        // (confirm_paid menerima order ini) atau refund.
        const cancelledByBuyer = await buyerCancelledMatches(amount, since);
        if (cancelledByBuyer.length) {
          const codes = cancelledByBuyer.map((o) => `<code>${esc(o.order_code)}</code>`).join(", ");
          console.log(`[gopay] ${amount} cocok dengan order batal-oleh-pembeli (${cancelledByBuyer.map((o) => o.order_code).join(", ")}), tidak dikonfirmasi otomatis`);
          await logMutation(n, amount, "unmatched", { candidates: cancelledByBuyer.map((o) => ({ order_code: o.order_code, total_idr: Number(o.total_idr), status: o.status })) });
          await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — nominalnya cocok dengan order ${codes} yang sudah DIBATALKAN pembeli, jadi tidak dikonfirmasi otomatis. Cek lalu konfirmasi manual dari panel admin (Lainnya › Mutasi GoPay) atau refund.`);
          return respond(res, 200, { ok: true, matched: false, candidates: cancelledByBuyer.length, cancelled: cancelledByBuyer.map((o) => o.order_code) });
        }
        // Alert HANYA bila kemungkinan pembeli web salah nominal: ada order
        // qris_gopay aktif dengan base_total ≤ nominal < base_total + 1000.
        // Pembayaran lain (order WA/manual) cukup dicatat di log (Telegram = PAID saja).
        const near = await nearMissOrders(amount, since);
        if (near.length) {
          const list = near.slice(0, 3).map((o) => `<code>${esc(o.order_code)}</code> ${fmtIDR(o.total_idr)}`).join(", ");
          await logMutation(n, amount, "near", { candidates: near.slice(0, 5).map((o) => ({ order_code: o.order_code, total_idr: Number(o.total_idr) })) });
          await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — tidak cocok persis, mungkin salah nominal (${list}). Cek manual.`);
          return respond(res, 200, { ok: true, matched: false, candidates: 0, near: near.length });
        }
        console.log(`[gopay] ${amount} received, no web order matches (manual/WA payment?)`);
        await logMutation(n, amount, "unmatched");
        await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — tidak cocok dengan order web mana pun (order WA/manual?). Cek di Lainnya › Mutasi GoPay.`);
        return respond(res, 200, { ok: true, matched: false, candidates: 0 });
      }
      await logMutation(n, amount, "ambiguous", { candidates: candidates.map((o) => ({ order_code: o.order_code, total_idr: Number(o.total_idr), status: o.status })) });
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> via QRIS GoPay — ${candidates.length} order cocok (ambigu), cek manual.`);
      return respond(res, 200, { ok: true, matched: false, candidates: candidates.length });
    }

    const order = decision.order;
    const result = await confirmPaid(order.id, {}, { user_id: null, label: "auto-gopay", source: "auto_gopay" });
    if (!result?.ok) {
      // Race: sudah dikonfirmasi lewat panel/bot di detik yang sama → diam.
      const { data: fresh } = await supabase.from("orders").select("status").eq("id", order.id).maybeSingle();
      if (fresh && ["paid", "fulfilling", "done"].includes(fresh.status)) {
        console.log(`[gopay] ${order.order_code} already ${fresh.status} (race), no alert`);
        await logMutation(n, amount, "already", { order_code: order.order_code });
        return respond(res, 200, { ok: true, matched: true, order_code: order.order_code, already: fresh.status });
      }
      await logMutation(n, amount, "confirm_failed", { order_code: order.order_code });
      await alert(`💰 Uang masuk <b>${fmtIDR(amount)}</b> cocok dengan <code>${esc(order.order_code)}</code> tapi gagal dikonfirmasi (${esc(result?.message || "error")}) — cek manual.`);
      return respond(res, 200, { ok: false, matched: true, order_code: order.order_code, message: result?.message });
    }
    const name = order.custom_data?.buyer_name || order.custom_data?.nickname || order.custom_data?.username || "";
    await alert(`✅ Auto-konfirmasi QRIS GoPay <b>${fmtIDR(amount)}</b> → <code>${esc(order.order_code)}</code>${esc(cartLabel(order))}${name ? " " + esc(name) : ""}`);
    console.log(`[gopay] auto-confirmed ${order.order_code} (${amount})`);
    await logMutation(n, amount, "matched", { order_code: order.order_code });
    return respond(res, 200, { ok: true, matched: true, order_code: order.order_code });
  };
}
