// ═══════════════════════════════════════════════════════════
// Telegram Bot
// - Sends order notifications (new, paid, fulfilled, failed)
// - Handles inline button callbacks: confirm/reject/recheck
// - Long-polling (getUpdates) — no webhook/public URL needed
// Setup bot: @BotFather → /newbot → paste TELEGRAM_BOT_TOKEN env
// Get chat id: @userinfobot → paste TELEGRAM_CHAT_ID env
// ═══════════════════════════════════════════════════════════

import { reclaimVoucherOnRevive, releaseVoucherClaim } from "./voucher-claims.js";
import { isSecretKey } from "./login-cred.js";
import { hasVoucherClaim, loadCartRows } from "./cart.js";
import { kickHeartRouter, isHeartOrder } from "./heart/hooks.js";
import { isJokiOrder, jokiConfirmBlocked, kickJokiRouter, JOKI_ONLY_MSG } from "./joki/hooks.js";
import { supabase } from "./supabase.js";
import { refundMethodBlock, refundModeBlock, isPaypalRefund, paypalRefundUsd, fmtUsd } from "./money.js";
import { pushPaidOnce } from "./admin-push.js";
import { recordAlert, isPriceGuardReason } from "./admin-alerts.js";
import { invoiceLinkFor } from "./wa-invoice.js";
import { recheckUniPlayOrder } from "./fulfill.js";
import { getSaldo } from "./uniplay.js";
import { isSharingMember, isSharingLead } from "./sharing.js";
import { preorderDueBlock, sharingRefundBlock } from "./order-guards.js";
import { pushOrderToSheet, pullPricelist, fetchGifters, pokeStockRecompute } from "./sheet-sync.js";
import {
  isAwaitingBalance,
  markBalanceSent,
  clearBalanceWait,
  parseBalanceReply,
  postBalanceUpdate,
  startNightlyBalance,
} from "./nightly-balance.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const SITE_URL = process.env.PUBLIC_SITE_URL || "https://skyra.id";

// Owner 13/12/2026: semua urusan pindah ke admin panel. TG_BOT_ENABLED=false
// → bot tidak polling, tidak menerima perintah, dan tidak mengirim pesan apa
// pun. notifyAdmin tetap tercatat di panel (admin_alerts) + notif HP.
// Kode bot tidak dihapus supaya bisa dinyalakan lagi saat darurat.
export const TG_BOT_ENABLED = String(process.env.TG_BOT_ENABLED ?? "true").toLowerCase() !== "false";

const API = `https://api.telegram.org/bot${TOKEN}`;

// Track message_id per order for editing after state changes
const orderMessageMap = new Map(); // orderId → telegram message_id

// ─────────────────────────────────────────────
// Low-level: send / edit / answer callback
// ─────────────────────────────────────────────
async function tg(method, body) {
  if (!TG_BOT_ENABLED) return { ok: false, description: "telegram disabled (TG_BOT_ENABLED=false)" };
  if (!TOKEN) {
    console.warn("⚠️  TELEGRAM_BOT_TOKEN not set, skipping", method);
    return null;
  }

  // One retry with linear backoff for transient network errors
  // (ConnectTimeoutError, DNS blips, 5xx from Telegram). Fire-and-forget
  // sites that call this from startBot / editMessage callbacks need
  // exceptions to NOT propagate — the loop must keep running — so we
  // return a sentinel { ok: false, description } instead of throwing.
  const attempts = 2;
  const timeoutMs = method === "getUpdates" ? 35_000 : 15_000;
  let lastErr = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(`${API}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json();
      if (!data.ok) {
        const desc = String(data.description || "").toLowerCase();
        if (!desc.includes("message is not modified")) {
          console.error(`TG ${method} failed:`, data.description);
        }
      }
      return data;
    } catch (err) {
      lastErr = err;
      const msg = err?.message || String(err);
      const willRetry = attempt < attempts;
      console.error(
        `TG ${method} fetch error (attempt ${attempt}/${attempts})${willRetry ? ", retrying" : ""}:`,
        msg,
      );
      if (willRetry) {
        // Linear 1500ms backoff — enough to clear a brief DNS or egress hiccup
        // without pushing getUpdates past the next long-poll window.
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  return { ok: false, description: `fetch error: ${lastErr?.message || lastErr}` };
}

async function send(text, extra = {}) {
  return await tg("sendMessage", {
    chat_id: CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

// Owner-facing alert used by handlers that hit a condition the model
// can't resolve (unmapped gateway status, surprising webhook payload).
// Thin export over `send` so the HTML + chat-id convention stays here.
// meta (opsional): { kind, level: "info"|"important", orderCode, title }
// → selalu dicatat di panel (Peringatan); Telegram hanya kalau bot menyala.
export async function notifyAdmin(text, extra = {}, meta = {}) {
  await recordAlert(text, meta);
  if (!TG_BOT_ENABLED) return { ok: true, skipped: "telegram disabled" };
  return await send(text, extra);
}

function isNotModifiedError(res) {
  const desc = String(res?.description || "").toLowerCase();
  return desc.includes("message is not modified");
}

// Try to edit; on a real failure (NOT "message is not modified"), post a
// fresh card via send() so the admin still sees current state + buttons.
// Returns the Telegram response of whichever call succeeded (or the last
// one tried). On "not modified", nothing's logged — the content was
// already up to date, which is a no-op, not an error.
async function editMessage(messageId, text, extra = {}) {
  const res = await tg("editMessageText", {
    chat_id: CHAT_ID,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
  if (res && res.ok !== false) return res;
  if (isNotModifiedError(res)) return res;
  // Real reject (BUTTON_URL_INVALID, message not found after pm2 restart,
  // stale message id, parse-mode error). tg() already logged the raw
  // description; we add our own line pointing at the message id so grep is
  // easier. Then fall through to a fresh send() so the card isn't lost.
  console.warn(
    `[telegram] editMessage ${messageId} failed: ${res?.description || "unknown"} (code ${res?.error_code || "?"}); posting fresh card instead`,
  );
  const fallback = await tg("sendMessage", {
    chat_id: CHAT_ID,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
  return fallback;
}

// Prefer the message the admin actually tapped (cb.message.message_id)
// as the edit target; fall back to the in-memory orderMessageMap when
// we're outside a callback (poller, webhook, cron). The callback id is
// authoritative — it's the exact message Telegram just surfaced the
// button from — and it survives pm2 restarts, which wipe the map.
function pickMessageId(cb, orderId) {
  return cb?.message?.message_id || orderMessageMap.get(orderId);
}

// HTML-escape user-supplied values so they can't break the message parse
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function answerCallback(callbackId, text = "") {
  return await tg("answerCallbackQuery", { callback_query_id: callbackId, text });
}

// ─────────────────────────────────────────────
// Format order → readable Telegram message
// ─────────────────────────────────────────────
function fmtIDR(n) {
  return "Rp " + Number(n).toLocaleString("id-ID");
}

// Build the wa.me digits part from a buyer-entered phone string:
//   "081234"      → "6281234"   (leading 0 → 62)
//   "+62812..."   → "62812..."  (strip the +)
//   "62812..."    → "62812..."  (leave as-is)
//   "60812..."    → "60812..."  (Malaysian prefix, leave)
//   ""            → ""          (no phone → no link)
// Anything shorter than ~8 digits after normalization is considered invalid
// and the caller renders plain text instead.
function waDigits(raw) {
  const digitsOnly = String(raw || "").replace(/\D/g, "");
  if (!digitsOnly) return "";
  // Leading 0 is Indonesia local → international 62. Other country codes
  // (62, 60, 65, …) come in already-international from the form and are
  // left alone.
  const normalized = digitsOnly.startsWith("0") ? "62" + digitsOnly.slice(1) : digitsOnly;
  return normalized.length >= 8 ? normalized : "";
}

// Aksi keranjang dari bot → order-actions (import dinamis: order-actions mengimpor modul ini).
async function cartAction(action, orderId) {
  try {
    const { ORDER_ACTIONS } = await import("./order-actions.js");
    return await ORDER_ACTIONS[action](orderId, "", { user_id: null, label: "telegram", source: "telegram" });
  } catch (e) {
    console.error(`[telegram] aksi keranjang ${action} gagal:`, e?.message || e);
    return { ok: false, message: "Gagal memproses keranjang — coba dari panel admin" };
  }
}

// Keranjang: keterangan pembayaran dari angka KERANJANG (payment_meta.cart), bukan bagian baris.
function cartPaySuffix(o) {
  const cm = o?.payment_meta?.cart || {};
  if (o?.payment_method === "paypal" && cm.usd_total) return ` $${Number(cm.usd_total).toFixed(2)}`;
  if (o?.payment_method === "qris_gopay" && cm.unique_code_idr) return ` · kode unik +${fmtIDR(cm.unique_code_idr)}`;
  return "";
}

// SATU kartu untuk seluruh keranjang (order baru / sudah dibayar): kode keranjang, jumlah
// item, daftar item (nama × qty, bagian), dan nominal ASLI yang dicek: total keranjang,
// kode unik QRIS keranjang, USD PayPal keranjang. rows = semua baris keranjang.
// Sama dengan kartu order biasa: tanpa modal / harga supplier.
export function fmtCart(rows) {
  const list = (rows || []).slice().sort((a, b) => (Number(a.cart_index) || 0) - (Number(b.cart_index) || 0));
  const a = list[0];
  if (!a) return "";
  const pmMap = { wallet: "Wallet", paypal: "PayPal", wise: "Wise / bank transfer", qris_gopay: "QRIS GoPay (manual)", manual: "Manual (confirmed)" };
  const statuses = [...new Set(list.map((r) => String(r.status)))];
  const statusTxt = statuses.length === 1 ? statuses[0].toUpperCase() : "CAMPURAN";
  const cm = a.payment_meta?.cart || {};
  // Keranjang bisa berisi item dari beberapa game (keranjang global, 21/12/2026): nama game
  // ditulis per item bila gamenya lebih dari satu; item supplier otomatis diberi tanda.
  const gameNames = [...new Set(list.map((r) => String(r.game_name || "")))];
  const mixed = gameNames.length > 1;
  const items = list.map(
    (r, i) =>
      `${i + 1}. ${mixed ? `<i>${esc(r.game_name)}</i> · ` : ""}<b>${esc(r.product_name)}</b>${Number(r.qty) > 1 ? ` ×${Number(r.qty)}` : ""} — ${fmtIDR(r.total_idr)}` +
      (r.supplier && r.supplier !== "manual" ? " · <i>otomatis</i>" : "") +
      ` · <code>${esc(r.order_code)}</code>${statuses.length > 1 ? ` <i>(${esc(r.status)})</i>` : ""}`,
  );
  const cd = a.custom_data || {};
  const rawName = [cd.name, cd.buyer_name].find((v) => typeof v === "string" && v.trim());
  const phoneDigits = a.phone ? waDigits(a.phone) : "";
  const phoneTxt = a.phone ? (phoneDigits ? `<a href="https://wa.me/${phoneDigits}">${esc(a.phone)}</a>` : esc(a.phone)) : null;
  const pembeli = [rawName ? esc(rawName.trim()) : null, phoneTxt, a.email ? esc(a.email) : null].filter(Boolean).join(" · ") || "<i>(no contact)</i>";
  return (
    `🛒 <b>KERANJANG ${esc(statusTxt)}</b> · <code>${esc(a.cart_code || a.order_code)}</code> · ${list.length} item` +
    `\n━━━━━━━━━━━━━━━` +
    `\n\n<b>🎮 ITEM</b> — ${mixed ? `${gameNames.length} game` : esc(a.game_name)}\n${items.join("\n")}` +
    `\n\n<b>💳 BAYAR (satu pembayaran)</b>\n<b>${fmtIDR(a.cart_total_idr)}</b> · ${pmMap[a.payment_method] || esc(a.payment_method || "(unknown)")}${cartPaySuffix(a)}` +
    (cm.base_total_idr != null && Number(cm.base_total_idr) !== Number(a.cart_total_idr) ? `\n<i>harga barang ${fmtIDR(cm.base_total_idr)}</i>` : "") +
    (a.voucher_code ? `\n<i>voucher ${esc(a.voucher_code)} −${fmtIDR(cm.voucher_discount_idr ?? 0)}</i>` : "") +
    `\n<i>Angka per item di atas hanya pembagian — yang dicek di mutasi adalah total keranjang.</i>` +
    `\n\n<b>👤 PEMBELI</b>\n${pembeli}` +
    `\n\n🧾 <a href="${SITE_URL}/order/${esc(a.cart_code || a.order_code)}">Invoice</a>`
  );
}

export function fmtOrder(o) {
  // Layout "B — kartu bersection" (owner pick, 10/12/2026). Order of the
  // sections follows how she works an order:
  //   head      status + order code
  //   PRODUK    what was bought
  //   KIRIM KE  where it goes (target fields, gifter, add-on, schedule)
  //   BAYAR     amount + method
  //   PEMBELI   name + WA link + email
  //   INTERNAL  owner-only numbers (gifter $/rate/sisa, joki breakdown…)
  //   footer    notes, invoice link, supplier refs
  // Only the Telegram owner reads this group, so internal numbers stay in.

  const statusEmoji = {
    pending_payment: "⏳",
    paid: "💰",
    fulfilling: "⚙️",
    done: "✅",
    failed: "❌",
    expired: "⌛",
    cancelled: "🚫",
    refunded: "↩️",
  }[o.status] || "❓";
  const section = (title, lines) => {
    const body = lines.filter(Boolean);
    return body.length ? `\n\n<b>${title}</b>\n` + body.join("\n") : "";
  };
  const cd = o.custom_data || {};

  // ── head ─────────────────────────────────────────────────────────
  const head = `${statusEmoji} <b>${esc(String(o.status).toUpperCase())}</b> · <code>${esc(o.order_code)}</code>`;

  // ── PRODUK ───────────────────────────────────────────────────────
  const qtyLine = o.qty && o.qty > 1 ? ` <i>(×${o.qty})</i>` : "";
  const produk = section("🎮 PRODUK", [
    `${esc(o.game_name)} · <b>${esc(o.product_name)}</b>${qtyLine}`,
  ]);

  // ── KIRIM KE ─────────────────────────────────────────────────────
  // Buyer contact fields leak into custom_data on some forms; they live in
  // PEMBELI instead. `email` in custom_data is usually the LOGIN email
  // (Heartopia/Canva), so only hide it when it equals the contact email.
  const BUYER_KEYS = new Set([
    "phone", "email", "name", "whatsapp", "contact", "contact_phone",
    "contact_email", "wa", "nomor_wa", "buyer_name", "buyer_email",
  ]);
  // Owner-only bookkeeping → INTERNAL section, not KIRIM KE.
  const INTERNAL_KEYS = new Set([
    "gifter_rate_idr_at_pick", "gifter_sisa_usd_at_pick", "gifter_usd_needed",
    "friend_preselected", "addon_friendship_price_idr", "addon_friendship_opened",
    "gifter_changed_from", "gifter_changed_at", "friend_reset_at", "gifter_fetch_failed",
    "needs_admin_pick", "boost_breakdown", "boost_current", "boost_target",
    "boost_method", "boost_ui_method", "gifter_code", "preselected_gifter_name",
  ]);
  // Per-product section title + labels: every form asks for different
  // things (login vs ID vs app account vs phone number vs joki), so the
  // card names the section after what the admin is about to do with it.
  const slug = String(o.game_slug || "");
  const hasPassword = Object.keys(cd).some((k) => /pass/i.test(k));
  const kind =
    slug === "joki-mlbb" ? "joki"
    : slug.startsWith("ppob-") ? "ppob"
    : slug.startsWith("app-") ? "app"
    : slug === "sky-via-gift" ? "gift"
    : hasPassword ? "login"
    : "id";
  const kirimTitle = {
    joki: "🏆 DATA JOKI",
    ppob: "📱 NOMOR TUJUAN",
    app: "📧 AKUN APP",
    gift: "🎯 KIRIM KE",
    login: "🔐 LOGIN AKUN",
    id: "🎯 KIRIM KE",
  }[kind];
  const LABELS = {
    friend_code: "Friend code",
    user_id: kind === "ppob" ? "Nomor tujuan" : "User ID",
    server_id: "Server ID", zone_id: "Zone ID", server: "Server",
    username: "Username", nickname: "Nickname", player_id: "Player ID",
    email: kind === "app" ? "Email akun" : "Login email",
    login_email: "Login email", login_identifier: "Login (username/email)",
    account: "Akun", password: "Password", backup_code: "Backup code",
    login_method: "Login via", preferred_role: "Role", hero_request: "Request hero",
    heroes: "Hero", current_rank: "Rank sekarang", target_rank: "Rank target",
    device: "Device", location: "Lokasi",
  };
  // Login cards: account → password → backup code → method first, the
  // rest in form order. Other kinds keep the form's own order.
  const LOGIN_ORDER = ["account", "login_identifier", "login_email", "email", "username", "password", "backup_code", "login_method", "server"];
  const rank = (k) => {
    const i = LOGIN_ORDER.indexOf(k);
    return kind === "login" || kind === "joki" ? (i === -1 ? 99 : i) : 0;
  };
  const fmtVal = (v) => (typeof v === "object" ? JSON.stringify(v) : String(v));
  const orderEmail = String(o.email || "").trim().toLowerCase();
  const targetLines = Object.entries(cd)
    .filter(([k, v]) => {
      if (v == null || v === "") return false;
      const key = k.toLowerCase();
      if (INTERNAL_KEYS.has(key)) return false;
      if (key === "email") return String(v).trim().toLowerCase() !== orderEmail;
      return !BUYER_KEYS.has(key);
    })
    .sort(([a], [b]) => rank(a.toLowerCase()) - rank(b.toLowerCase()))
    // Password / backup code: never in Telegram (plain text or "lc1:" ciphertext alike).
    // Admin opens it in the panel ("Lihat password/kode", decrypted on this VPS, audit-logged).
    .map(([k, v]) =>
      isSecretKey(k)
        ? `${esc(LABELS[k.toLowerCase()] || k)}: 🔒 <i>lihat di panel admin</i>`
        : `${esc(LABELS[k.toLowerCase()] || k)}: <code>${esc(fmtVal(v))}</code>`,
    );

  if (o.game_slug === "sky-via-gift") {
    if (cd.gifter_changed_from && cd.gifter_code) {
      targetLines.push(`Gifter: <b>${esc(cd.gifter_changed_from)}</b> → <b>${esc(cd.gifter_code)}</b>`);
    } else if (cd.gifter_code) {
      targetLines.push(`Gifter: <b>${esc(cd.gifter_code)}</b>`);
    } else if (cd.needs_admin_pick) {
      targetLines.push(`Gifter: <i>belum dipilih (admin pick)</i>`);
    }
    if (cd.addon_friendship_opened) {
      const fee = cd.addon_friendship_price_idr ? ` (+${fmtIDR(cd.addon_friendship_price_idr)})` : "";
      targetLines.push(`Add-on: buka friendship ✅${fee}`);
    }
    if (o.scheduled_send_at) {
      targetLines.push(`⏰ Jadwal: <b>${esc(fmtJakarta(o.scheduled_send_at))}</b>`);
    } else if (cd.gifter_code) {
      targetLines.push(`⏰ Jadwal: <i>nunggu friend add (tap "Friend Added")</i>`);
    }
  }
  const kirim = section(kirimTitle, targetLines);

  // ── BAYAR ────────────────────────────────────────────────────────
  const pmMap = {
    doku: "QRIS / E-Wallet / Bank",
    ipaymu: "QRIS / VA / E-Wallet / Retail",
    wallet: "Wallet",
    paypal: "PayPal",
    wise: "Wise / bank transfer",
    qris_gopay: "QRIS GoPay (manual)",
    manual: "Manual (confirmed)",
  };
  const pmLabel = pmMap[o.payment_method] || o.payment_method || "(unknown)";
  const meta = o.payment_meta || {};
  const usdSuffix = o.payment_method === "paypal" && meta.usd_total
    ? ` $${Number(meta.usd_total).toFixed(2)}`
    : o.payment_method === "qris_gopay" && meta.unique_code_idr
      ? ` · kode unik +${fmtIDR(meta.unique_code_idr)}`
      : "";
  const originalMethod = meta.method && meta.method !== o.payment_method
    ? ` <i>(awalnya ${esc(meta.method)})</i>`
    : "";
  const channelSuffix = o.doku_channel ? ` · ${esc(String(o.doku_channel).replace(/_/g, " "))}` : "";
  const feeSuffix = o.admin_fee_idr ? ` · fee ${fmtIDR(o.admin_fee_idr)}` : "";
  const voucherLine = o.voucher_code
    ? `<i>voucher ${esc(o.voucher_code)} −${fmtIDR(o.voucher_discount_idr)}</i>`
    : null;
  // Baris keranjang (cart): yang DITAGIH & dicek di mutasi adalah total KERANJANG (satu
  // pembayaran untuk semua item). total_idr baris ini hanya bagiannya — ditulis sebagai
  // keterangan, tidak pernah sebagai nominal yang harus dibayar.
  const bayar = o.cart_id
    ? section("💳 BAYAR", [
        `<b>${fmtIDR(o.cart_total_idr)}</b> · ${pmLabel}${cartPaySuffix(o)}${originalMethod}`,
        `🛒 total keranjang <code>${esc(o.cart_code)}</code> (${Number(o.cart_size) || "?"} item, satu pembayaran)`,
        `<i>bagian item ini: ${fmtIDR(o.total_idr)} (item ${Number(o.cart_index) || "?"}/${Number(o.cart_size) || "?"}) — bukan nominal untuk dicocokkan</i>`,
        o.voucher_code ? `<i>voucher ${esc(o.voucher_code)} −${fmtIDR(meta.cart?.voucher_discount_idr ?? o.voucher_discount_idr)} (seluruh keranjang)</i>` : null,
      ])
    : section("💳 BAYAR", [
        `<b>${fmtIDR(o.total_idr)}</b> · ${pmLabel}${usdSuffix}${originalMethod}${channelSuffix}${feeSuffix}`,
        voucherLine,
      ]);

  // ── PEMBELI ──────────────────────────────────────────────────────
  const rawName = [cd.name, cd.buyer_name].find((v) => typeof v === "string" && v.trim());
  const phoneDigits = o.phone ? waDigits(o.phone) : "";
  const phoneTxt = o.phone
    ? phoneDigits
      ? `<a href="https://wa.me/${phoneDigits}">${esc(o.phone)}</a>`
      : esc(o.phone)
    : null;
  const pembeliParts = [rawName ? esc(rawName.trim()) : null, phoneTxt, o.email ? esc(o.email) : null].filter(Boolean);
  const pembeli = section("👤 PEMBELI", [pembeliParts.length ? pembeliParts.join(" · ") : "<i>(no contact)</i>"]);

  // ── INTERNAL ─────────────────────────────────────────────────────
  const internal = [];
  if (o.game_slug === "sky-via-gift") {
    const bits = [];
    if (cd.gifter_usd_needed != null) bits.push(`USD $${Number(cd.gifter_usd_needed).toFixed(2)}`);
    if (cd.gifter_sisa_usd_at_pick != null) bits.push(`sisa $${Number(cd.gifter_sisa_usd_at_pick).toFixed(2)}`);
    if (bits.length) internal.push(bits.join(" · "));
    if (cd.friend_preselected) internal.push("buyer pilih gifter sendiri (sudah berteman)");
    if (cd.gifter_fetch_failed) internal.push("⚠️ gagal baca saldo gifter saat checkout");
  }
  if (Array.isArray(cd.boost_breakdown)) {
    cd.boost_breakdown.forEach((r) =>
      internal.push(`${esc(r.tier)} · ${r.starsHere}★ × ${fmtIDR(r.ratePerStar)} = ${fmtIDR(r.lineTotal)}`),
    );
  }
  if (cd.boost_ui_method || cd.boost_method) {
    internal.push(`metode joki: ${esc(cd.boost_ui_method || cd.boost_method)}`);
  }
  internal.push(`supplier: ${esc(o.supplier)}`);
  // Robux USN: sumber diputuskan DB saat dibayar (migrasi web 2026122130). Chat ini = owner.
  if (o.game_slug === "roblox-username" && o.payment_meta?.fulfil_source) {
    internal.push(o.payment_meta.fulfil_source === "own_stock" ? "📦 stok Robux sendiri, kirim manual (jangan beli di adstore)" : "sumber: adstore");
  }
  if (o.uniplay_order_id) internal.push(`uniplay: <code>${esc(o.uniplay_order_id)}</code>`);
  const internalBlock = section("🔧 INTERNAL", internal.map((l) => `<i>${l}</i>`));

  // ── footer ───────────────────────────────────────────────────────
  const notesLine = o.notes ? `\n\n📝 <i>${esc(o.notes)}</i>` : "";
  const invoiceLine = `\n\n🧾 <a href="${SITE_URL}/order/${esc(o.order_code)}">Invoice</a>`;

  return (
    head +
    `\n━━━━━━━━━━━━━━━` +
    produk +
    kirim +
    bayar +
    pembeli +
    internalBlock +
    notesLine +
    invoiceLine
  );
}

// Jakarta-time formatter for human-readable schedule display in Telegram
// (admin reads these on her phone and expects WIB, not UTC).
function fmtJakarta(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString("id-ID", {
    weekday: "short", day: "numeric", month: "short",
    hour: "2-digit", minute: "2-digit",
    timeZone: "Asia/Jakarta",
  }) + " WIB";
}

// ─────────────────────────────────────────────
// Build WhatsApp "send invoice" URL for click-to-WA pattern
// Hera clicks the button → WA opens on her device with pre-filled
// text to the customer's phone. No WA gateway needed.
// ─────────────────────────────────────────────
// Telegram inline-button URLs are capped at 256 bytes (hard reject with
// BUTTON_URL_INVALID, and it takes the whole editMessage down with it —
// see the FULFILLED-card regression). The invoice template used to blow
// past that limit once urlencoded. Keep the prefilled WA text minimal;
// the full details are on /order/{code} anyway, and admin can edit the
// message before sending.
export function buildInvoiceWaUrl(order) {
  // Full thank-you template lives behind api.skyra.id/wa/<code> (see
  // wa-invoice.js) because Telegram button URLs max out at 256 bytes.
  // Fall back to the old short prefill if the signed link can't be built.
  const signed = invoiceLinkFor(order);
  if (signed) return signed;
  const digits = waDigits(order.phone);
  if (!digits) return null;
  const msg =
    `Hi! Your Skyra Store order ${order.order_code} is complete ✨\n` +
    `Details: ${SITE_URL}/order/${order.order_code}`;
  const url = `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
  if (url.length > 240) return `https://wa.me/${digits}`;
  return url;
}

// buildInvoiceMailtoUrl was removed — Telegram inline buttons only accept
// http(s):// and tg:// schemes. A mailto: URL triggers BUTTON_URL_INVALID,
// which rejects the editMessage entirely and left admin's card stuck on
// PROCESSING (SKY-20261208-295CD8). If the email prefill is wanted back,
// add a /invoice-mail/[code] redirect route on skyra-marketplace that
// returns a 302 to a built mailto: URL, and wire the button to that.

// ─────────────────────────────────────────────
// Notification helpers (called from poller / webhook)
// ─────────────────────────────────────────────
// Persist the message_id of a card so a future edit (Mark DONE/FAILED/REFUND,
// restart-time refresh) can target the same message. Writes to BOTH the
// in-process cache and the orders row — #30 was in-memory only, so pm2
// restart lost the mapping. Best-effort: a DB write failure never blocks
// the card itself.
async function rememberCardMessage(orderId, messageId, { markPaid = false, markPending = false } = {}) {
  orderMessageMap.set(orderId, messageId);
  try {
    const updates = { tg_message_id: messageId };
    if (markPaid) updates.tg_paid_notified_at = new Date().toISOString();
    if (markPending) updates.tg_pending_notified_at = new Date().toISOString();
    await supabase.from("orders").update(updates).eq("id", orderId);
  } catch (e) {
    console.error(`[telegram] persist message_id failed for ${orderId}:`, e?.message || e);
  }
}

// Read the message_id for an order, falling back to DB when the in-memory
// cache is empty (post-restart). Null if no card has been sent yet.
async function recallCardMessage(orderId) {
  const cached = orderMessageMap.get(orderId);
  if (cached) return cached;
  try {
    const { data } = await supabase
      .from("orders")
      .select("tg_message_id")
      .eq("id", orderId)
      .maybeSingle();
    if (data?.tg_message_id) {
      orderMessageMap.set(orderId, data.tg_message_id);
      return data.tg_message_id;
    }
  } catch (e) {
    console.error(`[telegram] recall message_id failed for ${orderId}:`, e?.message || e);
  }
  return null;
}

export async function notifyNewOrder(order) {
  const keyboard = {
    inline_keyboard: [
      [
        { text: "✅ Udah Bayar (manual)", callback_data: `confirm_paid:${order.id}` },
        { text: "🚫 Cancel", callback_data: `cancel:${order.id}` },
      ],
    ],
  };
  // Keranjang: SATU kartu untuk seluruh keranjang (dipanggil untuk baris pertama saja, lihat
  // poller.js). Tombolnya menunjuk baris pertama; konfirmasi/batal berlaku untuk keranjang.
  let body = fmtOrder(order);
  if (order.cart_id) {
    const rows = await loadCartRows(supabase, order.cart_id);
    if (!rows || rows.length !== Number(order.cart_size)) throw new Error(`keranjang ${order.cart_code} belum terbaca lengkap`);
    body = fmtCart(rows);
  }
  const msg = `🔔 <b>ORDER BARU</b> (nunggu pembayaran)\n\n${body}`;
  const result = await send(msg, { reply_markup: keyboard });
  if (result?.ok) {
    await rememberCardMessage(order.id, result.result.message_id, { markPending: true });
    // Baris keranjang lain ikut ditandai sudah diumumkan (kartunya satu).
    if (order.cart_id) {
      await supabase.from("orders").update({ tg_pending_notified_at: new Date().toISOString() }).eq("cart_id", order.cart_id).is("tg_pending_notified_at", null);
    }
  }
}

// Keranjang dibayar: SATU kartu ringkasan pembayaran (total keranjang, kode unik / USD,
// daftar item). Dikirim sekali, saat baris PERTAMA diumumkan. Kartu per item tetap dikirim
// sesudahnya karena tombol kerja (Processing / DONE / gifter) memang per item; bagian BAYAR
// kartu item menampilkan total keranjang, bukan bagian baris.
async function sendCartPaidSummary(order) {
  try {
    const rows = await loadCartRows(supabase, order.cart_id);
    if (!rows || !rows.length) return;
    await send(`💰 <b>KERANJANG DIBAYAR</b> — ${rows.length} item, kartu per item menyusul\n\n${fmtCart(rows)}`);
  } catch (e) {
    console.warn(`[telegram] kartu ringkasan keranjang ${order.cart_code} gagal:`, e?.message || e);
  }
}

// TG_NOTIFY_PAID=false → kartu PAID tidak dikirim ke Telegram lagi (diganti
// notif HP / Web Push). tg_paid_notified_at tetap distempel: poller
// memakainya supaya order tidak diumumkan/diproses ulang.
const TG_NOTIFY_PAID = String(process.env.TG_NOTIFY_PAID ?? "true").toLowerCase() !== "false";

export async function notifyPaid(order) {
  // Notif HP admin: hanya saat PAID pertama kali (klaim atomik di dalam).
  if (order && !order.tg_paid_notified_at) {
    pushPaidOnce(order).catch((e) => console.warn("[push] paid gagal:", e?.message || e));
  }
  if (!TG_NOTIFY_PAID || !TG_BOT_ENABLED) {
    if (order?.id && !order.tg_paid_notified_at) {
      await supabase.from("orders").update({ tg_paid_notified_at: new Date().toISOString() }).eq("id", order.id);
    }
    return;
  }
  if (order.cart_id && order.id === order.cart_id && !order.tg_paid_notified_at) await sendCartPaidSummary(order);
  const isManual = order.supplier === "manual" || order.supplier === "lapakgaming";
  // Kursi Sharing Member: bukan alur gifter (lead yang kirim gift) → kartu order manual biasa.
  const sharingMember = isSharingMember(order);
  const isSkyGift = order.game_slug === "sky-via-gift" && !sharingMember;
  const hasGifter = !!order.custom_data?.gifter_code;
  const needsFriendAdd =
    isSkyGift && hasGifter && !order.friend_added_at && !order.custom_data?.friend_preselected;
  const needsAdminPick = isSkyGift && !hasGifter;

  let msg;
  if (isSkyGift && needsAdminPick) {
    msg = `💰 <b>PAYMENT RECEIVED</b> — gift order, admin assign gifter\n\n${fmtOrder(order)}`;
  } else if (isSkyGift && needsFriendAdd) {
    msg = `💰 <b>PAYMENT RECEIVED</b> — buyer harus add gifter dulu\n\n${fmtOrder(order)}`;
  } else if (isSkyGift && order.custom_data?.friend_preselected) {
    msg = `💰 <b>PAYMENT RECEIVED</b> — buyer sudah berteman, bisa langsung kirim\n\n${fmtOrder(order)}`;
  } else {
    msg = sharingMember || isSharingLead(order)
      ? `💰 <b>PAYMENT RECEIVED</b> — ${sharingMember ? "Sharing Member (gift dikirim lead)" : "Sharing Lead"}, atur tim di panel › Lainnya › Tim Sharing\n\n${fmtOrder(order)}`
      : isManual
      ? `💰 <b>PAYMENT RECEIVED</b> — perlu fulfillment manual\n\n${fmtOrder(order)}`
      : `💰 <b>PAYMENT RECEIVED</b> — auto-fulfilling…\n\n${fmtOrder(order)}`;
  }

  // Keyboard matrix:
  //   sky-via-gift + no gifter_code → [Pilih Gifter] [Mark FAILED]
  //   sky-via-gift + gifter_code + !friend_added_at + !preselected →
  //                                   [Friend Added] [Mark DONE] [Mark FAILED]
  //   sky-via-gift + gifter_code + (friend_added_at OR preselected) →
  //                                   [Mark DONE] [Mark FAILED]
  //   other manual order            → [Set Processing] [Mark DONE] [Mark FAILED]
  //   auto-fulfilled (uniplay)      → no keyboard (handled by poller)
  let keyboard;
  if (isHeartOrder(order)) {
    // Heart: worker dipilih otomatis; aksi lewat menu Heart di admin panel.
    msg = `💰 <b>PAYMENT RECEIVED</b> — Heart (worker dipilih otomatis, kelola di menu Heart)\n\n${fmtOrder(order)}`;
    keyboard = undefined;
  } else if (isJokiOrder(order)) {
    // Joki Sky: dikerjakan worker Joki; aksi lewat menu Joki (bukan tombol umum).
    msg = `💰 <b>PAYMENT RECEIVED</b> — Joki Sky (kelola di menu Joki)\n\n${fmtOrder(order)}`;
    keyboard = undefined;
  } else if (isSkyGift && needsAdminPick) {
    keyboard = {
      inline_keyboard: [
        [{ text: "🎁 Pilih Gifter", callback_data: `assign_gifter:${order.id}` }],
        [{ text: "❌ Mark FAILED", callback_data: `mark_failed:${order.id}` }],
      ],
    };
  } else if (isSkyGift && needsFriendAdd) {
    keyboard = {
      inline_keyboard: [
        [{ text: "👋 Friend Added (mulai 72h)", callback_data: `friend_added:${order.id}` }],
        [
          { text: "✅ Mark DONE", callback_data: `mark_done:${order.id}` },
          { text: "❌ Mark FAILED", callback_data: `mark_failed:${order.id}` },
        ],
        [{ text: "🔁 Ganti Gifter", callback_data: `change_gifter:${order.id}` }],
      ],
    };
  } else if (isSkyGift) {
    // Preselected or friend already added — can send anytime.
    keyboard = {
      inline_keyboard: [
        [
          { text: "✅ Mark DONE", callback_data: `mark_done:${order.id}` },
          { text: "❌ Mark FAILED", callback_data: `mark_failed:${order.id}` },
        ],
        [{ text: "🔁 Ganti Gifter", callback_data: `change_gifter:${order.id}` }],
      ],
    };
  } else if (isManual) {
    keyboard = {
      inline_keyboard: [
        [
          { text: "▶ Set Processing", callback_data: `set_processing:${order.id}` },
          { text: "✅ Mark DONE", callback_data: `mark_done:${order.id}` },
        ],
        [{ text: "❌ Mark FAILED", callback_data: `mark_failed:${order.id}` }],
      ],
    };
  } else {
    keyboard = undefined;
  }

  const mid = await recallCardMessage(order.id);
  const opts = keyboard ? { reply_markup: keyboard } : {};
  if (mid) {
    // editMessage falls through to a fresh send() if the message was
    // deleted on Telegram's side; its return path updates orderMessageMap.
    // Stamp tg_paid_notified_at here regardless so the restart guard
    // catches this card the next time poller sees status=paid.
    await editMessage(mid, msg, opts);
    await supabase
      .from("orders")
      .update({ tg_paid_notified_at: new Date().toISOString() })
      .eq("id", order.id);
  } else {
    const result = await send(msg, opts);
    if (result?.ok) {
      await rememberCardMessage(order.id, result.result.message_id, { markPaid: true });
    }
  }
}

// International payment methods. Refund rule (owner 17/12/2026) lives in
// src/money.js refundMethodBlock: PayPal (web orders) IS refundable — base
// price back, PayPal fee not returned; Wise / legacy_wise / legacy_paypal
// stay non-refundable (refund_order RPC rejects them too). Migrated
// Heart/Joki orders carry legacy_paypal / legacy_wise
// (src/heart/migrate.js, src/joki/migrate.js).
const INTL_METHODS = new Set(["paypal", "wise", "legacy_paypal", "legacy_wise"]);
export function isInternationalPayment(order) {
  const m = String(order?.payment_method || "").toLowerCase();
  return INTL_METHODS.has(m);
}

// Manual-confirm methods whose payment_method must survive confirm_paid
// (instead of being rewritten to "manual"): PayPal/Wise (refund guards key
// off it — PayPal refundable at base price, Wise not) and QRIS GoPay (sheet METODE + fee rule key off it).
export function keepsPaymentMethodOnConfirm(order) {
  const m = (order?.payment_method || "").toLowerCase();
  return m === "paypal" || m === "wise" || m === "qris_gopay";
}

// Refund fee: 0.7% of total, rounded up (matches the DB default on
// refund_order.p_fee_pct). Mirrored in the bot UI so admin sees the
// same number the RPC will compute — bot never *sends* p_fee_pct so
// the DB default stays authoritative.
// Mirrors public.refund_fee_idr() in the DB (owner 11/12/2026: refund
// what the store actually received). Saldo → no cut; iPaymu QRIS → 0.5%
// up to Rp100k, 0.7% above; other iPaymu channels → the admin fee the
// buyer paid on top. The RPC's own numbers win on the final message.
export function refundBreakdown(order) {
  const total = Number(order?.total_idr || 0);
  let fee;
  if (order?.payment_method === "wallet") fee = 0;
  // PayPal: harga dasar kembali utuh; fee PayPal yang dibayar pembeli tidak
  // pernah masuk total_idr dan tidak dikembalikan (owner 17/12/2026).
  else if (isPaypalRefund(order)) fee = 0;
  else if (order?.payment_method === "ipaymu" && /QRIS/i.test(order?.doku_channel || ""))
    fee = Math.ceil(total * (total > 100000 ? 0.007 : 0.005));
  // QRIS GoPay merchant: free up to Rp100k, 0.7% above (merchant-absorbed).
  // Baris keranjang (cart): tier ditentukan total keranjang yang dibayar sekali
  // (cart_total_idr), fee dihitung dari total baris — sama dengan refund_fee_idr di DB.
  else if (order?.payment_method === "qris_gopay")
    fee = Number(order?.cart_total_idr ?? total) > 100000 ? Math.ceil(total * 0.007) : 0;
  else fee = Number(order?.admin_fee_idr || 0);
  return { fee, net: Math.max(0, total - fee) };
}

// Rows (0 or 1) of refund buttons for a final-status card. Returns an
// empty array for non-refundable methods (Wise, legacy intl) so the keyboard caller can spread it
// without a dead row. refund_order RPC also rejects already-refunded
// orders, so leaving the button on an edited message after a refund
// is harmless — the second click errors cleanly.
function refundRows(order) {
  if (refundMethodBlock(order)) return [];
  return [[{ text: "💸 REFUND", callback_data: `refund_start:${order.id}` }]];
}

// Dialog "pilih mode" untuk order PayPal: tanpa potongan; manual = kirim balik
// USD dasar lewat PayPal, wallet = saldo rupiah. USD tidak tercatat → tombol
// Manual mati (cek nominal manual).
function paypalRefundPick(order) {
  const canWallet = !!order.user_id;
  const { usd, error } = paypalRefundUsd(order);
  const { net } = refundBreakdown(order);
  const walletBtn = canWallet
    ? { text: "👛 Ke Wallet", callback_data: `refund_confirm:${order.id}:wallet` }
    : { text: "👛 Ke Wallet (guest ✗)", callback_data: `refund_noop:${order.id}:nouser` };
  const manualBtn = usd != null
    ? { text: `📤 PayPal ${fmtUsd(usd)}`, callback_data: `refund_confirm:${order.id}:manual` }
    : { text: "📤 PayPal (USD ✗)", callback_data: `refund_noop:${order.id}:nousd` };
  const keyboard = {
    inline_keyboard: [
      [walletBtn, manualBtn],
      [{ text: "◀ Batal", callback_data: `refund_cancel:${order.id}` }],
    ],
  };
  const text =
    `💸 <b>PILIH MODE REFUND (PayPal)</b>\n\n${fmtOrder(order)}\n\n` +
    `Yang dikembalikan = harga dasar order. Fee PayPal yang dibayar pembeli tidak dikembalikan, tanpa potongan lain.\n\n` +
    `• <b>Wallet</b>: saldo Skyra Wallet user ditambah ${fmtIDR(net)} otomatis\n` +
    (usd != null
      ? `• <b>Manual</b>: kirim balik lewat PayPal: <b>${fmtUsd(usd)}</b>, bot tandai refunded`
      : `• <b>Manual</b>: ✗ ${esc(error)}`) +
    (canWallet ? "" : `\n\n<i>⚠️ Order guest (tanpa akun) — wallet mode nggak bisa.</i>`);
  return { text, keyboard };
}

// cb is the Telegram callback (optional) — only present when this is
// triggered by an admin tapping a button. Threading it through lets the
// edit target the message the admin just tapped from, which survives a
// pm2 restart that wiped orderMessageMap.
export async function notifyFulfilled(order, cb = null) {
  // Invoice links go inside the HTML body, not in an inline URL button.
  // Telegram's Bot API rejects the entire editMessage with BUTTON_URL_INVALID
  // if any inline button has a non-http(s)/tg URL or exceeds 256 bytes;
  // mailto: triggered that on SKY-20261208-295CD8, and an over-long wa.me
  // URL could do the same. HTML anchors have no such constraint, and
  // Telegram auto-renders them inline.
  const waUrl = buildInvoiceWaUrl(order);
  const invoiceLines = [];
  if (waUrl) invoiceLines.push(`📤 <a href="${waUrl}">Kirim invoice via WA</a>`);
  if (order.email) {
    // Display the email as text — Telegram auto-links it to the device's
    // mail client on tap. Subject hint lives next to it so admin knows
    // what to type (the mailto: prefill is gone with the URL-button).
    invoiceLines.push(`📧 ${esc(order.email)} · subject: <code>Order ${esc(order.order_code)} selesai</code>`);
  }
  const invoiceBlock = invoiceLines.length ? `\n\n${invoiceLines.join("\n")}` : "";
  const msg = `✅ <b>ORDER FULFILLED</b>\n\n${fmtOrder(order)}${invoiceBlock}`;

  // Keyboard is callback-only now — no URL buttons at all for this card.
  const keyboard = { inline_keyboard: [...refundRows(order)] };

  // Panel actions (cb=null) after a pm2 restart: fall back to the DB-stored
  // card id so the existing card is edited instead of a duplicate posted.
  const mid = pickMessageId(cb, order.id) || (await recallCardMessage(order.id));
  if (mid) await editMessage(mid, msg, { reply_markup: keyboard });
  else await send(msg, { reply_markup: keyboard });
}

export async function notifyFailed(order, reason, cb = null) {
  // Gagal otomatis (supplier/poller) → peringatan panel + notif HP. Gagal
  // yang ditandai admin sendiri tidak perlu diumumkan balik.
  // Gagal karena price guard sudah diumumkan oleh fulfill.js (notifyAdmin
  // kind price_guard) → jangan dobel di panel.
  const isPriceGuard = isPriceGuardReason(reason);
  if (reason !== "Manual admin override" && reason !== "(refund cancelled)" && !isPriceGuard) {
    await recordAlert(
      `❌ <b>ORDER FAILED</b> ${esc(order?.order_code || "")}\n${esc(order?.product_name || "")}\n${esc(reason || "")}`,
      { kind: "order_failed", level: "important", orderCode: order?.order_code || null },
    );
  }
  const keyboard = isHeartOrder(order) || isJokiOrder(order) ? { inline_keyboard: [] } : {
    inline_keyboard: [
      [
        { text: "🔁 Retry", callback_data: `retry:${order.id}` },
        { text: "🔍 Recheck UniPlay", callback_data: `recheck:${order.id}` },
      ],
      ...refundRows(order),
    ],
  };
  const msg = `❌ <b>ORDER FAILED</b>\n\n${fmtOrder(order)}\n\n⚠️ <i>${esc(reason)}</i>`;
  const mid = pickMessageId(cb, order.id) || (await recallCardMessage(order.id));
  // Owner 12/12/2026: Telegram only announces PAID orders. A failure
  // updates the existing paid card in place (no new message); if there
  // is no card, it shows up only in the admin panel ("Gagal").
  if (mid) await editMessage(mid, msg, { reply_markup: keyboard });
}

export async function notifyRefunded(order, refundResult, adminLabel) {
  const header = `💸 <b>ORDER REFUNDED</b>`;
  // Prefer the fee/net the RPC actually computed; fall back to a local
  // calc only if an older RPC build returns no fields (defensive, not
  // expected post-#61 DB fix).
  const total = Number(refundResult.total_idr ?? order.total_idr ?? 0);
  const fallback = refundBreakdown({ ...order, total_idr: total });
  const fee = Number(refundResult.fee_idr ?? fallback.fee);
  const net = Number(refundResult.net_idr ?? fallback.net);

  const feeLine = `<i>Potongan fee: ${fmtIDR(fee)}</i>`;
  // PayPal manual: yang dikirim balik = USD dasar (dari RPC; cadangan: payment_meta).
  const paypalUsd = isPaypalRefund(order) && refundResult.mode === "manual"
    ? Number(refundResult.refund_usd ?? order?.payment_meta?.refund_usd ?? paypalRefundUsd(order).usd ?? 0)
    : null;
  const modeText =
    paypalUsd != null
      ? `📤 <b>Kirim balik lewat PayPal</b> ${fmtUsd(paypalUsd)} (admin kirim sendiri)\n<i>Fee PayPal tidak dikembalikan</i>`
      : isPaypalRefund(order)
      ? `👛 <b>Wallet credit</b> ${fmtIDR(net)} → saldo baru ${fmtIDR(refundResult.new_balance ?? 0)}\n<i>Tanpa potongan · fee PayPal tidak dikembalikan</i>`
      : refundResult.mode === "wallet"
      ? `👛 <b>Wallet credit</b> ${fmtIDR(net)} → saldo baru ${fmtIDR(refundResult.new_balance ?? 0)}\n${feeLine}`
      : `📤 <b>Manual transfer</b> ${fmtIDR(net)} (admin kirim ke user via WA)\n${feeLine}`;
  const by = adminLabel ? `\n\n<i>By: ${esc(adminLabel)}</i>` : "";
  const msg = `${header}\n\n${fmtOrder(order)}\n\n${modeText}${by}`;
  const mid = await recallCardMessage(order.id);
  if (mid) await editMessage(mid, msg, {}); // strip keyboard — nothing left to action
  else await send(msg);
}

// Card re-renders for admin-panel actions (src/order-actions.js). Same
// text/keyboard as the matching Telegram callback branches.
export async function renderCancelledCard(order) {
  const mid = await recallCardMessage(order.id);
  if (mid) await editMessage(mid, `🚫 <b>CANCELLED</b>\n\n${fmtOrder(order)}`, {});
}

export async function renderProcessingCard(order) {
  const keyboard = {
    inline_keyboard: [[
      { text: "✅ Mark DONE", callback_data: `mark_done:${order.id}` },
      { text: "❌ Mark FAILED", callback_data: `mark_failed:${order.id}` },
    ]],
  };
  const mid = await recallCardMessage(order.id);
  if (mid) await editMessage(mid, `⚙️ <b>PROCESSING</b>\n\n${fmtOrder(order)}`, { reply_markup: keyboard });
}

// ─────────────────────────────────────────────
// Sky-via-gift: tampilkan daftar gifter buat admin pilih
// (fetched live dari Apps Script `?action=gifters`, filter yang sisa saldo cukup
// biar admin ga salah pilih gifter yang saldonya ga cukup).
// ─────────────────────────────────────────────
async function showPickGifter(cb, order) {
  const giftersRes = await fetchGifters();
  if (!giftersRes?.gifters?.length) {
    await answerCallback(cb.id, "Gagal fetch gifter list (cek Apps Script)");
    return;
  }
  // Order's total_idr adalah harga jual IDR. USD item = cost / rate_gift terbesar.
  // Approximation: admin sees sisa_usd di tombol, pilih yang cukup.
  const buttons = giftersRes.gifters.map((g) => ([
    { text: `${g.name} — sisa $${g.sisa_usd.toFixed(2)}`, callback_data: `pick_gifter:${order.id}:${g.name}` },
  ]));
  const keyboard = { inline_keyboard: buttons };
  const mid = pickMessageId(cb, order.id);
  const text = `🎁 <b>PILIH GIFTER</b>\n\n${fmtOrder(order)}\n\n<i>Siapa yang kirim gift ini? (pilih yang saldonya cukup)</i>`;
  if (mid) await editMessage(mid, text, { reply_markup: keyboard });
  else await send(text, { reply_markup: keyboard });
  await answerCallback(cb.id, "Pilih gifter dulu");
}

// Same picker UI, but the callback is assign_gifter (sets gifter_code WITHOUT
// marking done). Used for needs_admin_pick=true orders where admin still has
// to wait for the buyer to send a friend request before the gift can go out.
async function showAssignGifter(cb, order) {
  const giftersRes = await fetchGifters();
  if (!giftersRes?.gifters?.length) {
    await answerCallback(cb.id, "Gagal fetch gifter list (cek Apps Script)");
    return;
  }
  const buttons = giftersRes.gifters.map((g) => ([
    { text: `${g.name} — sisa $${g.sisa_usd.toFixed(2)}`, callback_data: `assign_gifter:${order.id}:${g.name}` },
  ]));
  const keyboard = { inline_keyboard: buttons };
  const mid = pickMessageId(cb, order.id);
  const text = `🎁 <b>ASSIGN GIFTER</b>\n\n${fmtOrder(order)}\n\n<i>Buyer akan diminta add friend gifter ini. Pilih yang saldonya cukup.</i>`;
  if (mid) await editMessage(mid, text, { reply_markup: keyboard });
  else await send(text, { reply_markup: keyboard });
  await answerCallback(cb.id, "Pilih gifter untuk di-assign");
}

// Change-gifter picker. Issue #69 — buyer sometimes is already friended
// with a different gifter than the one auto-picked at checkout. Filters
// out the current gifter and anyone whose `sisa_usd * rate_idr` doesn't
// cover the order's total_idr (conservative: total_idr ≥ cost_idr, so
// a gifter who fails this filter definitely can't afford the order at
// their rate). Always offers a cancel button to get back to the paid
// card without changing anything.
async function showChangeGifter(cb, order) {
  const giftersRes = await fetchGifters();
  if (!giftersRes?.gifters?.length) {
    await answerCallback(cb.id, "Gagal fetch gifter list (cek Apps Script)");
    return;
  }
  const currentGifter = order.custom_data?.gifter_code || "";
  // Compare in USD (the gifter's actual balance unit) when checkout stored
  // the USD needed. The IDR fallback (sisa × rate ≥ total) wrongly hides
  // gifters who can afford the item but whose modal < sale price.
  const usdNeeded = Number(order.custom_data?.gifter_usd_needed || 0);
  const totalIdr = Number(order.total_idr || 0);
  const affordable = giftersRes.gifters
    .filter((g) => g.name && g.name !== currentGifter)
    .filter((g) =>
      usdNeeded > 0
        ? Number(g.sisa_usd) >= usdNeeded
        : Number(g.rate_idr) > 0 && Number(g.sisa_usd) * Number(g.rate_idr) >= totalIdr,
    );

  const buttons = affordable.map((g) => ([
    {
      text: `${g.name} — sisa $${g.sisa_usd.toFixed(2)}`,
      callback_data: `change_gifter_do:${order.id}:${g.name}`,
    },
  ]));
  buttons.push([{ text: "↩️ Batal", callback_data: `change_gifter_cancel:${order.id}` }]);
  const keyboard = { inline_keyboard: buttons };
  const mid = pickMessageId(cb, order.id);
  const header = `🔁 <b>GANTI GIFTER</b>`;
  const noneLine = affordable.length === 0
    ? `\n\n<i>Tidak ada gifter lain yang saldonya cukup buat order ini.</i>`
    : `\n\n<i>Gifter sekarang: <b>${esc(currentGifter)}</b>. Pilih pengganti — 72h di-reset.</i>`;
  const text = `${header}\n\n${fmtOrder(order)}${noneLine}`;
  if (mid) await editMessage(mid, text, { reply_markup: keyboard });
  else await send(text, { reply_markup: keyboard });
  await answerCallback(cb.id, "Pilih gifter pengganti");
}

// ─────────────────────────────────────────────
// Callback handlers
// ─────────────────────────────────────────────
// ─── /cek_addon card (CCH 11/12/2026) ───
// Satu baris per pembeli + tombol toggle "sudah order joki" (flag
// custom_data.addon_joki_at). Dipakai command /cek_addon & callback addon_joki.
async function fetchAddonRows() {
  const { data } = await supabase
    .from("orders")
    .select("id, order_code, created_at, custom_data")
    .eq("game_slug", "sky-via-gift")
    .in("status", ["paid", "fulfilling"])
    .order("created_at", { ascending: true });
  return (data || []).filter((o) => !!o.custom_data?.addon_friendship_opened);
}

function buildAddonCard(rows) {
  // Yang BELUM diorder joki selalu di atas (urutan waktu order tetap di dalam grup).
  rows = [...rows].sort((a, b) => (a.custom_data?.addon_joki_at ? 1 : 0) - (b.custom_data?.addon_joki_at ? 1 : 0));
  if (!rows.length) return { text: "✅ Tidak ada add-on yang menunggu.", reply_markup: { inline_keyboard: [] } };
  const nama = (o) => o.custom_data?.buyer_name || "-";
  const lines = rows.map((o) => {
    const done = !!o.custom_data?.addon_joki_at;
    return `${done ? "✅" : "•"} ${esc(nama(o))} add on (${esc(o.custom_data?.gifter_code || "-")})${done ? " — sudah order joki" : ""}`;
  });
  const inline_keyboard = rows.slice(0, 50).map((o) => [{
    text: o.custom_data?.addon_joki_at
      ? `↩️ Batal joki · ${nama(o)}`.slice(0, 60)
      : `🧑‍🔧 Sudah order joki · ${nama(o)}`.slice(0, 60),
    callback_data: `addon_joki:${o.id}`,
  }]);
  return { text: `🕯️ <b>ADD ON</b> — ${rows.length}\n\n${lines.join("\n")}`, reply_markup: { inline_keyboard } };
}

// Logika guard harus sama dengan src/order-actions.js (aksi admin panel);
// refactor bersama direncanakan.
async function handleCallback(cb) {
  const data = cb.data || "";
  // Format: action:orderId[:extra...] — extra bisa berisi ":" (contoh gifter "SELRA 1")
  const parts = data.split(":");
  // Tombol dari pesan DAFTAR (/cek_addgift, /cek_addon) bukan kartu order:
  // jangan cache message id-nya, supaya edit kartu berikutnya (DONE/FAILED)
  // tidak menimpa pesan daftar. fa_list = friend_added versi daftar.
  const fromList = parts[0] === "fa_list" || parts[0] === "addon_joki";
  if (parts[0] === "fa_list") parts[0] = "friend_added";
  const action = parts[0];
  const orderId = parts[1];
  const extra = parts.slice(2).join(":");

  if (!orderId) {
    await answerCallback(cb.id, "Invalid callback");
    return;
  }

  // Cache message id
  if (cb.message?.message_id && !fromList) orderMessageMap.set(orderId, cb.message.message_id);

  // Order Heart diselesaikan lewat menu Heart (admin panel). Tombol umum
  // DONE/FAILED/Retry/Proses/Refund dari kartu lama ditolak di sini.
  if (["mark_done", "mark_failed", "retry", "set_processing", "refund_start", "refund_confirm", "refund_do", "recheck", "assign_gifter", "pick_gifter", "change_gifter", "change_gifter_do"].includes(action)) {
    const { data: hcheck } = await supabase.from("orders").select("supplier, game_slug").eq("id", orderId).maybeSingle();
    if (isHeartOrder(hcheck)) {
      await answerCallback(cb.id, "Selesaikan lewat menu Heart");
      return;
    }
    if (isJokiOrder(hcheck)) {
      await answerCallback(cb.id, JOKI_ONLY_MSG);
      return;
    }
  }
  // Order Joki lama (migrasi) / Joki saat sistem baru belum aktif: konfirmasi bayar & batal umum ditolak.
  if (["confirm_paid", "cancel", "cancel_yes"].includes(action)) {
    const { data: jcheck } = await supabase.from("orders").select("supplier, game_slug, custom_data").eq("id", orderId).maybeSingle();
    if (jokiConfirmBlocked(jcheck)) {
      await answerCallback(cb.id, JOKI_ONLY_MSG);
      return;
    }
  }

  if (action === "confirm_paid") {
    // Check current state first so we can give a better error
    const { data: existing } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!existing) {
      await answerCallback(cb.id, "Order not found");
      return;
    }
    // Keranjang: lewat pintu yang sama dengan panel (order-actions confirm_paid →
    // confirmPaidCart): update di baris PERTAMA keranjang (urutan kunci sama di semua
    // jalur), voucher sekali, audit / kartu / Sheet per baris.
    if (existing.cart_id) {
      const r = await cartAction("confirm_paid", orderId);
      await answerCallback(cb.id, r?.ok ? "Keranjang ditandai sudah bayar ✅" : String(r?.message || "Gagal").slice(0, 190));
      return;
    }
    if (["paid", "fulfilling", "done"].includes(existing.status)) {
      await answerCallback(cb.id, `Already ${existing.status}`);
      return;
    }
    // Allow confirm from any non-terminal payment state (pending/expired)
    const { data: order } = await supabase
      .from("orders")
      // Keep paypal/wise as-is: refund guards (refundMethodBlock in
      // money.js, refund_order RPC) key off payment_method, so overwriting
      // it with "manual" would re-enable REFUND on non-refundable Wise
      // orders and lose the PayPal base-price rule.
      .update({
        status: "paid",
        paid_at: new Date().toISOString(),
        payment_method: keepsPaymentMethodOnConfirm(existing) ? existing.payment_method : "manual",
      })
      .eq("id", orderId)
      .in("status", ["pending_payment", "expired"])
      .select()
      .single();

    if (order) {
      await answerCallback(cb.id, "Marked paid ✅");
      if (existing.status === "expired") await reclaimVoucherOnRevive(order).catch((e) => console.warn("[telegram:set_paid] reclaim voucher:", e?.message || e));
      // Bump vouchers.used_count on manual paid confirmation (fixes
      // skyrastore/skyra-marketplace#13). VIP vouchers (vip_mode=true)
      // land with voucher_discount_idr=0 — gate on >0 to skip them.
      // Baris keranjang (cart): voucher dihitung walau bagian diskon baris ini 0 (hasVoucherClaim).
      if (hasVoucherClaim(order)) {
        const { error: rpcErr } = await supabase.rpc("increment_voucher_usage", {
          p_code: order.voucher_code,
        });
        if (rpcErr) {
          console.error(
            `[telegram:set_paid] increment_voucher_usage failed for ${order.voucher_code} on ${order.order_code}:`,
            rpcErr.message,
          );
        }
      }
      await notifyPaid(order);
      await pushOrderToSheet(order); // insert ke ORDER WEB
      kickHeartRouter(order, "tg_confirm").catch(() => {});
      kickJokiRouter(order, "tg_confirm").catch(() => {});
    } else {
      await answerCallback(cb.id, `Can't confirm (current: ${existing.status})`);
    }
    return;
  }

  // Cancel is two-step (owner request 11/12/2026): an accidental tap only
  // opens a "yakin?" prompt. Only pending_payment orders can be cancelled,
  // so a stale button on an already-paid card can't wipe a paid order.
  if (action === "cancel") {
    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!order) {
      await answerCallback(cb.id, "Order not found");
      return;
    }
    if (order.status !== "pending_payment") {
      await answerCallback(cb.id, `Status ${order.status} — cancel cuma untuk order yang belum dibayar`);
      return;
    }
    await answerCallback(cb.id);
    const mid = pickMessageId(cb, orderId);
    const keyboard = {
      inline_keyboard: [[
        { text: "✅ Ya, cancel", callback_data: `cancel_yes:${orderId}` },
        { text: "↩️ Batal", callback_data: `cancel_no:${orderId}` },
      ]],
    };
    const text = `⚠️ <b>Yakin cancel ${esc(order.order_code)}?</b>\nKalau pembeli tetap bayar lewat link iPaymu, order otomatis aktif lagi.\n\n${fmtOrder(order)}`;
    if (mid) await editMessage(mid, text, { reply_markup: keyboard });
    else await send(text, { reply_markup: keyboard });
    return;
  }

  if (action === "cancel_no") {
    const { data: order } = await supabase.from("orders").select("*").eq("id", orderId).single();
    await answerCallback(cb.id, "Nggak jadi cancel");
    if (!order) return;
    const mid = pickMessageId(cb, orderId);
    const keyboard = order.status === "pending_payment"
      ? { inline_keyboard: [[
          { text: "✅ Udah Bayar (manual)", callback_data: `confirm_paid:${order.id}` },
          { text: "🚫 Cancel", callback_data: `cancel:${order.id}` },
        ]] }
      : { inline_keyboard: [] };
    const text = `🔔 <b>ORDER BARU</b> (nunggu pembayaran)\n\n${fmtOrder(order)}`;
    if (mid) await editMessage(mid, text, { reply_markup: keyboard });
    return;
  }

  if (action === "cancel_yes") {
    // Keranjang: batal lewat order-actions (baris pertama → seluruh keranjang, voucher dilepas sekali).
    const { data: pre } = await supabase.from("orders").select("*").eq("id", orderId).maybeSingle();
    if (pre?.cart_id) {
      const r = await cartAction("cancel_pending", orderId);
      await answerCallback(cb.id, r?.ok ? "Keranjang dibatalkan" : String(r?.message || "Gagal").slice(0, 190));
      return;
    }
    const { data: order } = await supabase
      .from("orders")
      .update({ status: "cancelled" })
      .eq("id", orderId)
      .eq("status", "pending_payment")
      .select()
      .single();

    if (!order) {
      await answerCallback(cb.id, "Nggak bisa cancel — status sudah berubah");
      return;
    }
    if (order) {
      await answerCallback(cb.id, "Cancelled");
      const mid = pickMessageId(cb, orderId);
      if (mid) await editMessage(mid, `🚫 <b>CANCELLED</b>\n\n${fmtOrder(order)}`, {});
      await releaseVoucherClaim(order).catch((e) => console.warn("[telegram:cancel] release voucher:", e?.message || e));
      await pushOrderToSheet(order); // cancelled → sheet (biar laba = 0)
    }
    return;
  }

  if (action === "retry") {
    // Reset to paid → poller will pick it up. Only a failed, not-refunded
    // order may be retried: an old card's Retry button on a refunded order
    // used to flip it back to paid and fulfil it again (buyer gets the
    // item AND the refund).
    const { data: order } = await supabase
      .from("orders")
      .update({ status: "paid" })
      .eq("id", orderId)
      .eq("status", "failed")
      .is("refunded_at", null)
      .select()
      .single();
    if (order) {
      await answerCallback(cb.id, "Queued for retry");
      await notifyPaid(order);
    } else {
      const { data: fresh } = await supabase.from("orders").select("status, refunded_at").eq("id", orderId).single();
      await answerCallback(
        cb.id,
        fresh?.refunded_at
          ? "Sudah di-refund — nggak bisa retry"
          : `Status ${fresh?.status || "?"} — retry cuma untuk order failed`,
      );
    }
    return;
  }

  if (action === "set_processing") {
    // Idempotent: if the poller already flipped paid → fulfilling (auto-
    // fulfillment path), admin's button press lands on a row that is no
    // longer "paid". Instead of refusing, read the current row and re-
    // render the DONE/FAILED card so the admin UI matches DB truth.
    const { data: existing } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!existing) {
      await answerCallback(cb.id, "Order not found");
      return;
    }

    const keyboard = {
      inline_keyboard: [[
        { text: "✅ Mark DONE", callback_data: `mark_done:${orderId}` },
        { text: "❌ Mark FAILED", callback_data: `mark_failed:${orderId}` },
      ]],
    };
    const renderProcessing = async (order, toast) => {
      await answerCallback(cb.id, toast);
      const mid = pickMessageId(cb, orderId);
      if (mid) await editMessage(mid, `⚙️ <b>PROCESSING</b>\n\n${fmtOrder(order)}`, { reply_markup: keyboard });
    };

    if (existing.status === "fulfilling") {
      // Already processing — just make the card reflect it. Don't push
      // to sheet again; the status row is already in sync.
      await renderProcessing(existing, "Sudah processing");
      return;
    }

    if (existing.status !== "paid") {
      await answerCallback(cb.id, `Can't set processing (current: ${existing.status})`);
      return;
    }

    const { data: order } = await supabase
      .from("orders")
      .update({ status: "fulfilling", fulfilling_at: new Date().toISOString() })
      .eq("id", orderId)
      .eq("status", "paid")
      .select()
      .single();
    if (order) {
      await renderProcessing(order, "Marked as processing");
      await pushOrderToSheet(order); // update sheet status → fulfilling
    } else {
      // Race: another worker flipped status between the select and the
      // conditional update. Re-read and show whatever's authoritative now.
      const { data: fresh } = await supabase.from("orders").select("*").eq("id", orderId).single();
      if (fresh && fresh.status === "fulfilling") {
        await renderProcessing(fresh, "Sudah processing");
      } else {
        await answerCallback(cb.id, `Can't set processing (current: ${fresh?.status || "unknown"})`);
      }
    }
    return;
  }

  if (action === "mark_done") {
    // Sky-via-gift wajib pilih gifter dulu sebelum di-mark done (biar sheet
    // tau mana gifter yang mengirim — modal + saldo terpakai dihitung dari sana).
    const { data: curOrder } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (!curOrder) {
      await answerCallback(cb.id, "Order not found");
      return;
    }
    if (curOrder.game_slug === "sky-via-gift" && !isSharingMember(curOrder) && !curOrder.custom_data?.gifter_code) {
      await showPickGifter(cb, curOrder);
      return;
    }
    // Pre-order yang masih kurang bayar: sama dengan panel (order-guards.js).
    if (["paid", "fulfilling"].includes(curOrder.status)) {
      const dueWhy = await preorderDueBlock(curOrder);
      if (dueWhy) {
        await answerCallback(cb.id, dueWhy.slice(0, 190));
        return;
      }
    }

    const { data: order } = await supabase
      .from("orders")
      .update({ status: "done", fulfilled_at: new Date().toISOString() })
      .eq("id", orderId)
      .in("status", ["paid", "fulfilling"])
      .select()
      .single();
    if (order) {
      await answerCallback(cb.id, "Marked DONE ✅");
      await notifyFulfilled(order, cb);
      await pushOrderToSheet(order); // manual done → ORDER WEB
      pokeStockRecompute(`telegram:done:${order.order_code}`).catch(() => {});
    } else {
      // Status wasn't in the allowed set; show what it actually is.
      const { data: fresh } = await supabase.from("orders").select("status").eq("id", orderId).single();
      if (fresh && fresh.status === "done") {
        // Already done, make the card reflect it rather than erroring.
        const { data: full } = await supabase.from("orders").select("*").eq("id", orderId).single();
        if (full) await notifyFulfilled(full, cb);
        await answerCallback(cb.id, "Sudah done");
      } else {
        await answerCallback(cb.id, `Can't mark done (current: ${fresh?.status || "unknown"})`);
      }
    }
    return;
  }

  // Admin pilih gifter untuk sky-via-gift. Simpan ke custom_data.gifter_code
  // lalu lanjut mark_done (reuse flow). Dipanggil otomatis dari mark_done
  // kalau gifter_code belum ada, sebagai fallback.
  if (action === "pick_gifter") {
    const gifterName = extra;
    if (!gifterName) { await answerCallback(cb.id, "Gifter kosong"); return; }
    const { data: cur } = await supabase.from("orders").select("custom_data").eq("id", orderId).single();
    if (!cur) { await answerCallback(cb.id, "Order not found"); return; }
    const newCustom = { ...(cur.custom_data || {}), gifter_code: gifterName };
    const { data: order } = await supabase
      .from("orders")
      .update({ status: "done", fulfilled_at: new Date().toISOString(), custom_data: newCustom })
      .eq("id", orderId)
      .in("status", ["paid", "fulfilling"])
      .select()
      .single();
    if (order) {
      await answerCallback(cb.id, `Gifter ${gifterName} ✓`);
      await notifyFulfilled(order, cb);
      await pushOrderToSheet(order);
      pokeStockRecompute(`telegram:gift-done:${order.order_code}`).catch(() => {});
    } else {
      await answerCallback(cb.id, "Can't mark done (status ga match)");
    }
    return;
  }

  // Assign gifter WITHOUT marking done. Used when checkout's auto-pick
  // failed (needs_admin_pick=true) — admin picks a gifter at paid stage,
  // then waits for buyer to add friend, then taps "Friend Added".
  // Fresh action here so the old pick_gifter stays as the mark-done shortcut.
  if (action === "assign_gifter") {
    const gifterName = extra;
    if (!gifterName) {
      // No gifter picked yet — show the picker. Fetch latest state so the
      // list reflects current balances, not checkout-time snapshot.
      const { data: fresh } = await supabase.from("orders").select("*").eq("id", orderId).single();
      if (!fresh) { await answerCallback(cb.id, "Order not found"); return; }
      await showAssignGifter(cb, fresh);
      return;
    }
    const { data: cur } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (!cur) { await answerCallback(cb.id, "Order not found"); return; }
    const newCustom = { ...(cur.custom_data || {}), gifter_code: gifterName, needs_admin_pick: false };
    const { data: order } = await supabase
      .from("orders")
      .update({ custom_data: newCustom })
      .eq("id", orderId)
      .select()
      .single();
    if (order) {
      await answerCallback(cb.id, `Gifter ${gifterName} ✓`);
      // Re-render the paid card so the "Friend Added" button shows up.
      await notifyPaid(order);
    } else {
      await answerCallback(cb.id, "Assign gagal");
    }
    return;
  }

  // Change gifter (#69) — admin picked the auto-assigned gifter but the
  // buyer is already friended with someone else. Three sub-actions:
  //   change_gifter:<id>                   → show picker
  //   change_gifter_do:<id>:<name>         → swap gifter, reset 72h
  //   change_gifter_cancel:<id>            → back to paid card
  if (action === "change_gifter") {
    const { data: fresh } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (!fresh) { await answerCallback(cb.id, "Order not found"); return; }
    if (fresh.game_slug !== "sky-via-gift") {
      await answerCallback(cb.id, "Bukan order sky-via-gift"); return;
    }
    if (!fresh.custom_data?.gifter_code) {
      await answerCallback(cb.id, "Belum ada gifter — pakai Pilih Gifter"); return;
    }
    if (!["paid", "fulfilling"].includes(fresh.status)) {
      await answerCallback(cb.id, `Status ${fresh.status} — ganti gifter hanya untuk paid/fulfilling`); return;
    }
    await showChangeGifter(cb, fresh);
    return;
  }

  if (action === "change_gifter_cancel") {
    const { data: fresh } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (!fresh) { await answerCallback(cb.id, "Order not found"); return; }
    await notifyPaid(fresh);
    await answerCallback(cb.id, "Batal");
    return;
  }

  if (action === "change_gifter_do") {
    const gifterName = extra;
    if (!gifterName) { await answerCallback(cb.id, "Gifter kosong"); return; }
    const { data: cur } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (!cur) { await answerCallback(cb.id, "Order not found"); return; }
    const oldGifter = cur.custom_data?.gifter_code || null;
    if (!oldGifter) {
      await answerCallback(cb.id, "Belum ada gifter — pakai Pilih Gifter"); return;
    }
    if (gifterName === oldGifter) {
      await answerCallback(cb.id, "Sudah gifter yang ini"); return;
    }

    // Pull fresh rate + sisa for the new gifter from Apps Script so the
    // stored snapshot reflects the state at swap time, not checkout time.
    const giftersRes = await fetchGifters();
    const picked = giftersRes?.gifters?.find((g) => g.name === gifterName);
    if (!picked) {
      await answerCallback(cb.id, "Gifter ga ketemu di Apps Script");
      return;
    }

    const nowIso = new Date().toISOString();
    const newCustom = {
      ...(cur.custom_data || {}),
      gifter_code: gifterName,
      gifter_rate_idr_at_pick: Number(picked.rate_idr) || null,
      gifter_sisa_usd_at_pick: Number(picked.sisa_usd) || null,
      gifter_changed_from: oldGifter,
      gifter_changed_at: nowIso,
      friend_preselected: false,
    };

    // Guard on status so a race with mark_done / mark_failed can't flip
    // a terminal order back to an open 72h window. Reset the friend-added
    // + scheduled timestamps because the new gifter needs a fresh request.
    const { data: updated } = await supabase
      .from("orders")
      .update({
        custom_data: newCustom,
        friend_added_at: null,
        scheduled_send_at: null,
      })
      .eq("id", orderId)
      .in("status", ["paid", "fulfilling"])
      .select()
      .single();

    if (!updated) {
      await answerCallback(cb.id, "Gagal (status bukan paid/fulfilling?)");
      return;
    }

    await answerCallback(cb.id, `Gifter: ${oldGifter} → ${gifterName}`);
    await send(
      `🔁 <b>GIFTER DIGANTI</b>\n\n<code>${esc(updated.order_code)}</code>\n` +
        `<b>${esc(oldGifter)}</b> → <b>${esc(gifterName)}</b>\n` +
        `<i>72h di-reset. Tekan Friend Added lagi kalau pembeli sudah temenan.</i>`,
    );
    await pushOrderToSheet(updated);
    await notifyPaid(updated);
    return;
  }

  // Friend request accepted by admin → kick off the 72h countdown.
  // scheduled_send_at = now + 72h so the status page can show "Estimasi kirim: …".
  // Toggle "sudah order joki" untuk add-on open friendship (/cek_addon).
  if (action === "addon_joki") {
    const { data: ord } = await supabase.from("orders").select("custom_data").eq("id", orderId).maybeSingle();
    if (!ord) {
      await answerCallback(cb.id, "Order tidak ditemukan");
      return;
    }
    const cd = { ...(ord.custom_data || {}) };
    const nowOn = !cd.addon_joki_at;
    if (nowOn) cd.addon_joki_at = new Date().toISOString();
    else delete cd.addon_joki_at;
    const { error } = await supabase.from("orders").update({ custom_data: cd }).eq("id", orderId);
    if (error) {
      await answerCallback(cb.id, "Gagal simpan");
      return;
    }
    await answerCallback(cb.id, nowOn ? "✅ Ditandai sudah order joki" : "↩️ Tanda joki dibatalkan");
    const card = buildAddonCard(await fetchAddonRows());
    if (cb.message?.message_id) await editMessage(cb.message.message_id, card.text, { reply_markup: card.reply_markup });
    return;
  }

  if (action === "friend_added") {
    const now = new Date();
    const scheduled = new Date(now.getTime() + 72 * 60 * 60 * 1000);
    const { data: order } = await supabase
      .from("orders")
      .update({
        friend_added_at: now.toISOString(),
        scheduled_send_at: scheduled.toISOString(),
      })
      .eq("id", orderId)
      .is("friend_added_at", null)
      .select()
      .single();
    if (!order) {
      await answerCallback(cb.id, "Sudah di-mark (atau order ga ditemukan)");
      return;
    }
    // Use the stored value: the DB trigger clamps scheduled_send_at to the
    // product's event_start (Feast items), so now+72h can be wrong.
    const schedAt = order.scheduled_send_at ? new Date(order.scheduled_send_at) : scheduled;
    const schedStr = schedAt.toLocaleString("id-ID", {
      timeZone: "Asia/Jakarta",
      weekday: "short", day: "numeric", month: "short",
      hour: "2-digit", minute: "2-digit",
    });
    await answerCallback(cb.id, `Jadwal kirim: ${schedStr}`);
    // Sheet W/X (friend added / jadwal kirim) only get written on push;
    // this path used to skip it (86EF3D, 177DD7 on 10/12/2026).
    await pushOrderToSheet(order);
    // Re-render the paid card without the "Friend Added" button — the
    // next useful action is Mark DONE once the 72h window elapses.
    await notifyPaid(order);
    return;
  }

  if (action === "mark_failed") {
    // Sharing: tidak bisa digagalkan sejak 3 hari sebelum season mulai (sama dengan panel, order-guards.js).
    {
      const { data: lockOrder } = await supabase.from("orders").select("*").eq("id", orderId).maybeSingle();
      const lockWhy = lockOrder && ["paid", "fulfilling"].includes(lockOrder.status) ? await sharingRefundBlock(lockOrder, { telegram: true }) : null;
      if (lockWhy) {
        await answerCallback(cb.id, lockWhy.slice(0, 190));
        return;
      }
    }
    // Only paid/fulfilling orders can be failed. A stale button must not
    // turn a done (delivered) or refunded/cancelled order into "failed"
    // — that zeroes its laba and re-opens Retry.
    const { data: order } = await supabase
      .from("orders")
      .update({ status: "failed" })
      .eq("id", orderId)
      .in("status", ["paid", "fulfilling"])
      .select()
      .single();
    if (order) {
      await answerCallback(cb.id, "Marked FAILED ❌");
      await notifyFailed(order, "Manual admin override", cb);
      await pushOrderToSheet(order); // failed → sheet (laba 0)
    } else {
      const { data: fresh } = await supabase.from("orders").select("status").eq("id", orderId).single();
      await answerCallback(cb.id, `Status ${fresh?.status || "?"} — failed cuma untuk order paid/processing`);
    }
    return;
  }

  // ─── Refund flow (3 steps: pick-mode → confirm → execute) ───
  // All three rejections (wrong status, already refunded, no user_id for
  // wallet mode) are enforced in refund_order RPC; the bot just gives
  // the caller nice buttons and surfaces the error text.
  if (action === "refund_start") {
    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!order) {
      await answerCallback(cb.id, "Order not found");
      return;
    }
    const startBlock = refundMethodBlock(order) || (await sharingRefundBlock(order, { telegram: true }));
    if (startBlock) {
      await answerCallback(cb.id, startBlock.slice(0, 190));
      return;
    }
    if (!["done", "failed"].includes(order.status)) {
      await answerCallback(cb.id, `Status ${order.status} — refund hanya untuk done/failed`);
      return;
    }
    if (order.refunded_at) {
      await answerCallback(cb.id, `Sudah di-refund (${order.refund_mode}) ${new Date(order.refunded_at).toLocaleString("id-ID")}`);
      return;
    }
    if (isPaypalRefund(order)) {
      const pick = paypalRefundPick(order);
      const pickMid = cb.message?.message_id;
      if (pickMid) await editMessage(pickMid, pick.text, { reply_markup: pick.keyboard });
      await answerCallback(cb.id, "");
      return;
    }
    const canWallet = !!order.user_id;
    const walletBtn = canWallet
      ? { text: "👛 Ke Wallet", callback_data: `refund_confirm:${orderId}:wallet` }
      : { text: "👛 Ke Wallet (guest ✗)", callback_data: `refund_noop:${orderId}:nouser` };
    const keyboard = {
      inline_keyboard: [
        [walletBtn, { text: "📤 Manual", callback_data: `refund_confirm:${orderId}:manual` }],
        [{ text: "◀ Batal", callback_data: `refund_cancel:${orderId}` }],
      ],
    };
    const { fee: pickFee, net: pickNet } = refundBreakdown(order);
    const text =
      `💸 <b>PILIH MODE REFUND</b>\n\n${fmtOrder(order)}\n\n` +
      `Total: ${fmtIDR(order.total_idr)} · Potongan fee: ${fmtIDR(pickFee)} · Bersih: <b>${fmtIDR(pickNet)}</b>\n\n` +
      `• <b>Wallet</b>: saldo user ditambah ${fmtIDR(pickNet)} otomatis\n` +
      `• <b>Manual</b>: kamu transfer ${fmtIDR(pickNet)} (bersih) ke user via WA, bot tandai refunded` +
      (canWallet ? "" : `\n\n<i>⚠️ Order guest (tanpa akun) — wallet mode nggak bisa.</i>`);
    const mid = cb.message?.message_id;
    if (mid) await editMessage(mid, text, { reply_markup: keyboard });
    await answerCallback(cb.id, "");
    return;
  }

  if (action === "refund_noop") {
    await answerCallback(cb.id, extra === "nouser" ? "Guest order — pakai Manual" : extra === "nousd" ? "USD order ini tidak tercatat — cek nominal manual di PayPal" : "Tidak bisa");
    return;
  }

  if (action === "refund_confirm") {
    const mode = extra;
    if (!["wallet", "manual"].includes(mode)) {
      await answerCallback(cb.id, "Mode invalid");
      return;
    }
    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!order) { await answerCallback(cb.id, "Order not found"); return; }
    if (order.refunded_at) {
      await answerCallback(cb.id, "Sudah di-refund");
      return;
    }
    // Kartu yang dibuka sebelum H-3 tidak boleh me-refund order Sharing sesudahnya.
    const confirmBlock = refundModeBlock(order, mode) || (await sharingRefundBlock(order, { telegram: true }));
    if (confirmBlock) {
      await answerCallback(cb.id, confirmBlock.slice(0, 190));
      return;
    }
    const { fee: confirmFee, net: confirmNet } = refundBreakdown(order);
    const modeLabel = mode === "wallet"
      ? `👛 Wallet credit (${fmtIDR(confirmNet)} → saldo user)`
      : `📤 Manual (kamu transfer ${fmtIDR(confirmNet)} ke user)`;
    const userLine = order.user_id
      ? `User: <code>${esc(order.email || order.user_id)}</code>`
      : `User: <i>guest</i> (${esc(order.email || order.phone || "no contact")})`;
    if (isPaypalRefund(order)) {
      // PayPal: tanpa potongan; manual = USD dasar lewat PayPal, wallet = rupiah.
      const usd = mode === "manual" ? paypalRefundUsd(order).usd : null;
      const amount = usd != null ? fmtUsd(usd) : fmtIDR(confirmNet);
      const ppText =
        `💸 <b>KONFIRMASI REFUND (PayPal)</b>\n\n` +
        `Order: <code>${esc(order.order_code)}</code>\n` +
        `${userLine}\n` +
        `Dikembalikan: <b>${amount}</b> (harga dasar; fee PayPal tidak dikembalikan)\n` +
        `Mode: ${usd != null ? `📤 Manual — kirim balik lewat PayPal: ${fmtUsd(usd)}` : `👛 Wallet credit (${fmtIDR(confirmNet)} → saldo Skyra Wallet user)`}\n\n` +
        `<i>Tekan YA untuk eksekusi. Tidak bisa dibatalkan setelahnya.</i>`;
      const ppKeyboard = {
        inline_keyboard: [
          [{ text: `✅ YA, REFUND ${amount}`, callback_data: `refund_do:${orderId}:${mode}` }],
          [{ text: "◀ Batal", callback_data: `refund_cancel:${orderId}` }],
        ],
      };
      const ppMid = cb.message?.message_id;
      if (ppMid) await editMessage(ppMid, ppText, { reply_markup: ppKeyboard });
      await answerCallback(cb.id, "");
      return;
    }
    const keyboard = {
      inline_keyboard: [
        [{ text: `✅ YA, REFUND ${fmtIDR(confirmNet)}`, callback_data: `refund_do:${orderId}:${mode}` }],
        [{ text: "◀ Batal", callback_data: `refund_cancel:${orderId}` }],
      ],
    };
    const text =
      `💸 <b>KONFIRMASI REFUND</b>\n\n` +
      `Order: <code>${esc(order.order_code)}</code>\n` +
      `${userLine}\n` +
      `Total order: ${fmtIDR(order.total_idr)}\n` +
      `Potongan fee: ${fmtIDR(confirmFee)}\n` +
      `Dikembalikan: <b>${fmtIDR(confirmNet)}</b>\n` +
      `Mode: ${modeLabel}\n\n` +
      `<i>Tekan YA untuk eksekusi. Tidak bisa dibatalkan setelahnya.</i>`;
    const mid = cb.message?.message_id;
    if (mid) await editMessage(mid, text, { reply_markup: keyboard });
    await answerCallback(cb.id, "");
    return;
  }

  if (action === "refund_do") {
    const mode = extra;
    if (!["wallet", "manual"].includes(mode)) {
      await answerCallback(cb.id, "Mode invalid");
      return;
    }
    const adminLabel = cb.from?.username
      ? `@${cb.from.username}`
      : (cb.from?.first_name || `tg:${cb.from?.id || "?"}`);

    // Aturan metode bayar (Wise/legacy ditolak, PayPal manual butuh USD tercatat)
    // dicek dulu supaya admin dapat pesan yang jelas; RPC tetap penjaga terakhir.
    // Kunci refund Sharing dicek ulang di langkah terakhir (kartu lama / tombol basi).
    const { data: doOrder } = await supabase.from("orders").select("*").eq("id", orderId).maybeSingle();
    const doBlock = doOrder && !doOrder.refunded_at ? refundModeBlock(doOrder, mode) || (await sharingRefundBlock(doOrder, { telegram: true })) : null;
    if (doBlock) {
      await answerCallback(cb.id, doBlock.slice(0, 190));
      return;
    }
    const { data: result, error } = await supabase.rpc("refund_order", {
      p_order_id: orderId,
      p_mode: mode,
      p_admin_label: adminLabel,
    });
    if (error) {
      await answerCallback(cb.id, `Gagal: ${error.message?.slice(0, 190) || "unknown"}`);
      await send(`❌ <b>Refund gagal</b>\n\nOrder id: <code>${esc(orderId)}</code>\nError: <code>${esc(error.message || "unknown")}</code>`);
      return;
    }
    // Re-fetch full order so notifyRefunded has fresh state (refunded_at, status).
    const { data: freshOrder } = await supabase.from("orders").select("*").eq("id", orderId).single();
    if (freshOrder) {
      await notifyRefunded(freshOrder, result, adminLabel);
      await pushOrderToSheet(freshOrder); // refunded → sheet (saldo balik)
      // Stock implications: a refund on a 'done' order doesn't re-add
      // supplier stock (the item was actually delivered). Skip poke.
    }
    await answerCallback(cb.id, `Refunded ${result?.refund_usd != null ? fmtUsd(result.refund_usd) : fmtIDR(result?.net_idr ?? result?.total_idr ?? 0)} ✓`);
    return;
  }

  if (action === "refund_cancel") {
    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();
    if (!order) { await answerCallback(cb.id, "Order not found"); return; }
    // Re-render the original done/failed card so the admin can still act.
    if (order.status === "done") await notifyFulfilled(order);
    else if (order.status === "failed") await notifyFailed(order, "(refund cancelled)");
    await answerCallback(cb.id, "Batal");
    return;
  }

  if (action === "recheck") {
    const result = await recheckUniPlayOrder(orderId);
    await answerCallback(cb.id, result.success ? "Recheck done — see logs" : `Fail: ${result.message}`);
    return;
  }

  await answerCallback(cb.id, "Unknown action");
}

// ─────────────────────────────────────────────
// Command handlers
// ─────────────────────────────────────────────
// ─────────────────────────────────────────────
// Nightly balance check — prompt + reply handling
// ─────────────────────────────────────────────
async function sendBalancePrompt() {
  await send(
    `🌙 <b>Saldo real malam ini yuk 💰</b>\n\n` +
      `<b>Reply format</b> (1 baris per gifter, pakai | atau koma):\n` +
      `<code>KODE_gifter | saldo_usd</code>\n\n` +
      `KODE = NAT, RASKY, SELRA, SELRA 1, SELRA 2, VOLTA, VEVE (case-insensitive).\n\n` +
      `Tambahin 2 baris khusus (saldo iTunes/Xbox buat login & roblox, SATUAN USD):\n` +
      `<code>login | &lt;usd&gt;</code> → HEARTOPIA LOGIN M15\n` +
      `<code>roblox | &lt;usd&gt;</code> → ROBLOX LOGIN K16\n\n` +
      `<b>Contoh:</b>\n` +
      `<code>NAT | 42.50\n` +
      `RASKY | 18.00\n` +
      `SELRA | 60.00\n` +
      `login | 55.00\n` +
      `roblox | 12.00</code>\n\n` +
      `<i>Reply sampai 2 jam ke depan, nanti bot bales selisih per gifter.</i>`,
  );
}

async function processBalanceReply(text) {
  const parsed = parseBalanceReply(text);
  if (!parsed) {
    await send(
      `❌ Format ga kena. Minimal 1 baris <code>nama|usd</code> atau <code>login|idr</code>. Coba lagi.`,
    );
    return;
  }

  const result = await postBalanceUpdate(parsed);
  if (!result.success) {
    await send(`❌ Gagal kirim ke sheet: ${esc(result.error || "unknown")}`);
    return;
  }

  // Apps Script replies with { gifters: [{name, selisih_usd}], login_selisih_idr, roblox_selisih_idr }
  // after writing to the sheet. Bot renders the diff so owner sees over/under
  // at a glance without opening the sheet. Falls back to counts-only if the
  // handler isn't returning selisih yet (CCH hasn't shipped the richer reply).
  const d = result.data || {};
  const giftersOut = Array.isArray(d.gifters) ? d.gifters : parsed.gifters;
  const lines = giftersOut.map((g) => {
    const diffRaw = g.selisih_usd ?? g.selisih ?? null;
    if (diffRaw === null || diffRaw === undefined) {
      return `   • ${esc(g.name)}: $${Number(g.saldo_usd ?? 0).toFixed(2)} written`;
    }
    const diff = Number(diffRaw);
    const sign = diff > 0 ? "+" : "";
    const flag = Math.abs(diff) >= 5 ? " ⚠️" : "";
    return `   • ${esc(g.name)}: selisih ${sign}$${diff.toFixed(2)}${flag}`;
  });

  const loginBit = parsed.login_usd !== null && parsed.login_usd !== undefined
    ? `\n🧾 Login: $${Number(parsed.login_usd).toFixed(2)}` +
      (d.login_selisih_usd !== undefined
        ? ` (selisih ${d.login_selisih_usd >= 0 ? "+" : ""}$${Number(d.login_selisih_usd).toFixed(2)})`
        : "")
    : "";
  const robloxBit = parsed.roblox_usd !== null && parsed.roblox_usd !== undefined
    ? `\n🎮 Roblox: $${Number(parsed.roblox_usd).toFixed(2)}` +
      (d.roblox_selisih_usd !== undefined
        ? ` (selisih ${d.roblox_selisih_usd >= 0 ? "+" : ""}$${Number(d.roblox_selisih_usd).toFixed(2)})`
        : "")
    : "";

  const warnings = Array.isArray(d.warnings) && d.warnings.length
    ? `\n\n⚠️ Warnings:\n${d.warnings.map((w) => `   • ${esc(w)}`).join("\n")}`
    : "";

  await send(
    `✅ <b>Saldo real tercatat</b>\n\n` +
      (lines.length ? lines.join("\n") : "   (tidak ada gifter)") +
      loginBit +
      robloxBit +
      warnings,
  );
  clearBalanceWait();
}

async function handleCommand(msg) {
  const text = (msg.text || "").trim();

  // Nightly balance reply — intercept BEFORE slash routing so owner's free-text
  // reply (name|usd|…) doesn't get mistaken for a bad command. Only triggers
  // when the 22:00 prompt is still within its 2h reply window.
  if (!text.startsWith("/") && isAwaitingBalance()) {
    await processBalanceReply(text);
    return;
  }

  if (text === "/start" || text === "/help") {
    await send(
      `🤖 <b>Skyra Bot</b>\n\n` +
        `<b>📊 Orders & Stats</b>\n` +
        `/stats — overview hari ini\n` +
        `/orders — 5 order terakhir\n` +
        `/pending — order yg butuh action\n` +
        `/status &lt;code&gt; — detail order\n` +
        `/cek_addgift — gift yg belum di-add teman (+ tombol)\n` +
        `/cek_addon — gift yg beli add-on open friendship\n` +
        `/confirm &lt;code&gt; — approve manual payment (PayPal/Wise/QRIS GoPay) → auto-fulfill\n` +
        `/refund &lt;code&gt; — refund order (done/failed), pilih mode\n` +
        `/revenue [day|week|month] — omzet\n\n` +
        `<b>💰 Supplier & Sync</b>\n` +
        `/saldo — saldo UniPlay\n` +
        `/saldocek — mulai cek saldo real malam ini (manual trigger; auto-fire 22:00 WIB)\n` +
        `/pullsheet — sync pricelist dari Sheet\n` +
        `/gifters_debug — cek data gifter yg dibaca web dari Sheet\n\n` +
        `<b>👤 User</b>\n` +
        `/user &lt;email&gt; — lookup user\n` +
        `/saldo_add &lt;email&gt; &lt;amount&gt; [note]\n` +
        `/saldo_sub &lt;email&gt; &lt;amount&gt; [note]\n\n` +
        `<b>🎫 Voucher</b>\n` +
        `/voucher_list — voucher aktif\n` +
        `/voucher_new &lt;code&gt; &lt;min&gt; &lt;%&gt; &lt;days&gt;\n` +
        `/voucher_off &lt;code&gt;\n\n` +
        `<b>⭐ VIP Member</b>\n` +
        `/vip_on &lt;email&gt; — grant VIP (account flag)\n` +
        `/vip_off &lt;email&gt; — revoke VIP\n` +
        `/vip_list — daftar VIP aktif\n\n` +
        `<b>📦 Katalog</b>\n` +
        `/stock_off &lt;sku&gt;  /stock_on &lt;sku&gt;\n` +
        `/game_off &lt;slug&gt; /game_on &lt;slug&gt;`
    );
    return;
  }

  // ─── /stats ───
  if (text === "/stats") {
    const todayISO = new Date().toISOString().slice(0, 10);
    const { data: today } = await supabase.from("orders")
      .select("status, total_idr").gte("created_at", todayISO);
    const paid = (today || []).filter((o) => ["paid", "fulfilling", "done"].includes(o.status));
    const rev = paid.reduce((s, o) => s + Number(o.total_idr || 0), 0);
    const { count: totalUsers } = await supabase.from("wallets").select("*", { count: "exact", head: true });
    const { data: wSum } = await supabase.from("wallets").select("balance_idr");
    const walletTotal = (wSum || []).reduce((s, w) => s + Number(w.balance_idr || 0), 0);
    await send(
      `📊 <b>Stats Skyra — ${todayISO}</b>\n` +
      `━━━━━━━━━━━━━━━\n` +
      `📥 Orders today: <b>${today?.length || 0}</b> (paid: ${paid.length})\n` +
      `💵 Revenue today: <b>${fmtIDR(rev)}</b>\n` +
      `👤 Users: <b>${totalUsers || 0}</b>\n` +
      `👛 Total wallet balance: <b>${fmtIDR(walletTotal)}</b>`
    );
    return;
  }

  // ─── /revenue [day|week|month] ───
  if (text.startsWith("/revenue")) {
    const period = text.split(/\s+/)[1] || "day";
    const now = new Date();
    const since = period === "month" ? new Date(now.getFullYear(), now.getMonth(), 1)
                : period === "week"  ? new Date(now.getTime() - 7 * 86400000)
                : new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const { data } = await supabase.from("orders")
      .select("total_idr, voucher_discount_idr, status")
      .gte("created_at", since.toISOString())
      .in("status", ["paid", "fulfilling", "done"]);
    const rev = (data || []).reduce((s, o) => s + Number(o.total_idr || 0), 0);
    const discount = (data || []).reduce((s, o) => s + Number(o.voucher_discount_idr || 0), 0);
    await send(
      `💵 <b>Revenue (${period})</b>\n` +
      `━━━━━━━━━━━━━━━\n` +
      `Gross: <b>${fmtIDR(rev)}</b> · ${data?.length || 0} orders\n` +
      `Voucher given out: ${fmtIDR(discount)}\n` +
      `Period: sejak ${since.toLocaleDateString("id-ID")}`
    );
    return;
  }

  // ─── /user <email> ───
  if (text.startsWith("/user ")) {
    const email = text.slice(6).trim().toLowerCase();
    const { data: userResp } = await supabase.auth.admin.listUsers();
    const u = userResp?.users?.find((x) => x.email?.toLowerCase() === email);
    if (!u) return await send(`❌ User <code>${esc(email)}</code> tidak ditemukan`);
    const [wallet, orders, claims] = await Promise.all([
      supabase.from("wallets").select("balance_idr").eq("user_id", u.id).maybeSingle(),
      supabase.from("orders").select("order_code, total_idr, status").eq("user_id", u.id).order("created_at", { ascending: false }).limit(5),
      supabase.from("vouchers_claimed").select("voucher_code, used_at").eq("user_id", u.id),
    ]);
    const claimTotal = claims.data?.length || 0;
    const claimUsed = (claims.data || []).filter((c) => c.used_at).length;
    const orderLines = (orders.data || []).slice(0, 5)
      .map((o) => `  • <code>${o.order_code}</code> ${o.status} ${fmtIDR(o.total_idr)}`).join("\n") || "  <i>(belum ada order)</i>";
    await send(
      `👤 <b>${esc(email)}</b>\n` +
      `━━━━━━━━━━━━━━━\n` +
      `💰 Balance: <b>${fmtIDR(wallet.data?.balance_idr || 0)}</b>\n` +
      `🎫 Voucher: ${claimUsed}/${claimTotal} used\n` +
      `📦 Recent orders:\n${orderLines}`
    );
    return;
  }

  // ─── /saldo_add <email> <amount> [note] ───
  if (text.startsWith("/saldo_add ") || text.startsWith("/saldo_sub ")) {
    const isAdd = text.startsWith("/saldo_add ");
    const parts = text.split(/\s+/);
    const email = (parts[1] || "").toLowerCase();
    const amount = Math.abs(parseInt(parts[2] || "0", 10));
    const note = parts.slice(3).join(" ") || (isAdd ? "Topup manual admin" : "Pengurangan manual admin");
    if (!email || !amount) return await send(`❌ Usage: <code>${isAdd ? "/saldo_add" : "/saldo_sub"} email amount [note]</code>`);

    const { data: userResp } = await supabase.auth.admin.listUsers();
    const u = userResp?.users?.find((x) => x.email?.toLowerCase() === email);
    if (!u) return await send(`❌ User <code>${esc(email)}</code> tidak ditemukan`);

    const { data, error } = await supabase.rpc("apply_wallet_tx", {
      p_user_id: u.id,
      p_tx_type: isAdd ? "admin_add" : "admin_sub",
      p_amount_idr: isAdd ? amount : -amount,
      p_description: note,
      p_related_order_id: null,
      p_midtrans_order_id: null,
    });
    if (error) return await send(`❌ RPC failed: <code>${esc(error.message)}</code>`);
    const balance = data?.balance ?? "?";
    await send(`${isAdd ? "✅" : "➖"} <b>${isAdd ? "+" : "-"}${fmtIDR(amount)}</b> ${esc(email)}\nSaldo baru: ${fmtIDR(balance)}\n📝 ${esc(note)}`);
    return;
  }

  // ─── /voucher_list ───
  if (text === "/voucher_list") {
    const { data } = await supabase.from("vouchers")
      .select("code, title, discount_type, discount_value, max_discount_idr, min_purchase_idr, used_count, max_uses, expires_at, is_active")
      .order("is_active", { ascending: false }).order("code");
    if (!data?.length) return await send("<i>Belum ada voucher.</i>");
    const lines = data.map((v) => {
      const d = v.discount_type === "percentage" ? `${v.discount_value}%` : fmtIDR(v.discount_value);
      const cap = v.max_uses ? `${v.used_count || 0}/${v.max_uses}` : `${v.used_count || 0}/∞`;
      const exp = v.expires_at ? new Date(v.expires_at).toLocaleDateString("id-ID") : "∞";
      const status = v.is_active ? "🟢" : "⚫";
      return `${status} <code>${v.code}</code> — ${d} min ${fmtIDR(v.min_purchase_idr)} · ${cap} · exp ${exp}`;
    }).join("\n");
    await send(`🎫 <b>Vouchers</b>\n━━━━━━━━━━━━━━━\n${lines}`);
    return;
  }

  // ─── /voucher_new <code> <min> <percent> <days> ───
  if (text.startsWith("/voucher_new ")) {
    const parts = text.split(/\s+/);
    const code = (parts[1] || "").toUpperCase();
    const min = parseInt(parts[2] || "0", 10);
    const pct = parseInt(parts[3] || "0", 10);
    const days = parseInt(parts[4] || "30", 10);
    if (!code || !min || !pct) return await send(`❌ Usage: <code>/voucher_new CODE min_idr percent days</code>\nContoh: <code>/voucher_new WELCOME10 100000 10 30</code>`);
    const expires = new Date(Date.now() + days * 86400000).toISOString();
    const { error } = await supabase.from("vouchers").insert({
      code, title: `${pct}% Off · Min ${fmtIDR(min)}`,
      description: `${pct}% off orders of ${fmtIDR(min)} or more. Valid for ${days} day${days === 1 ? "" : "s"}.`,
      discount_type: "percentage", discount_value: pct,
      min_purchase_idr: min, max_discount_idr: null, max_uses: null,
      per_user_limit: 1, is_public: true, is_active: true, expires_at: expires,
    });
    if (error) return await send(`❌ Insert failed: <code>${esc(error.message)}</code>`);
    await send(`✅ Voucher <code>${code}</code> created · ${pct}% off · min ${fmtIDR(min)} · exp ${days} hari`);
    return;
  }

  // ─── /voucher_off <code> ───
  if (text.startsWith("/voucher_off ")) {
    const code = text.slice(13).trim().toUpperCase();
    const { error } = await supabase.from("vouchers").update({ is_active: false }).eq("code", code);
    if (error) return await send(`❌ ${esc(error.message)}`);
    await send(`🔒 Voucher <code>${code}</code> dinonaktifkan`);
    return;
  }

  // ─── /vip_on <email> ───
  // Grant VIP status: insert a row in vip_members. The scope of games
  // that honor VIP pricing lives in settings.vip_game_slugs (shared
  // with the marketplace), so there's no per-user state to configure
  // here. Unlimited use by nature — the only cap is "is this user in
  // the table?". added_by stamps who ran the command.
  if (text.startsWith("/vip_on ")) {
    const email = text.slice(8).trim().toLowerCase();
    if (!email) return await send(`❌ Usage: <code>/vip_on email</code>`);
    const { data: userResp } = await supabase.auth.admin.listUsers();
    const u = userResp?.users?.find((x) => x.email?.toLowerCase() === email);
    if (!u) return await send(`❌ User <code>${esc(email)}</code> tidak ditemukan`);

    const addedByHandle = msg.from?.username
      ? `@${msg.from.username}`
      : (msg.from?.first_name || `tg:${msg.from?.id || "?"}`);
    const addedBy = `telegram:${addedByHandle}`;
    // upsert so re-running the command on an existing VIP is a no-op
    // rather than a PK violation. added_by gets refreshed, which is
    // fine — last admin to touch the row wins.
    const { error } = await supabase
      .from("vip_members")
      .upsert({ user_id: u.id, added_by: addedBy }, { onConflict: "user_id" });
    if (error) {
      return await send(`❌ Gagal menambah VIP: ${esc(error.message)}`);
    }

    // Read the current slug list for the confirmation card. If the
    // setting is empty / unparseable, show the raw value so the
    // mistake is visible.
    const { data: cfg } = await supabase
      .from("settings")
      .select("value")
      .eq("key", "vip_game_slugs")
      .maybeSingle();
    let slugs = [];
    try {
      const parsed = JSON.parse(cfg?.value || "[]");
      if (Array.isArray(parsed)) slugs = parsed;
    } catch { /* leave empty */ }

    await send(
      `⭐ <b>VIP ACTIVATED</b>\n` +
      `━━━━━━━━━━━━━━━\n` +
      `User: <code>${esc(email)}</code>\n` +
      `Scope: ${slugs.length ? slugs.map((s) => esc(s)).join(", ") : "(none configured)"}\n` +
      `Status: 🟢 Aktif`
    );
    return;
  }

  // ─── /vip_off <email> ───
  // Revoke: delete the vip_members row. Checkout immediately falls back
  // to regular pricing on the next order (price_vip_idr ignored).
  if (text.startsWith("/vip_off ")) {
    const email = text.slice(9).trim().toLowerCase();
    if (!email) return await send(`❌ Usage: <code>/vip_off email</code>`);
    const { data: userResp } = await supabase.auth.admin.listUsers();
    const u = userResp?.users?.find((x) => x.email?.toLowerCase() === email);
    if (!u) return await send(`❌ User <code>${esc(email)}</code> tidak ditemukan`);

    const { data: deleted, error } = await supabase
      .from("vip_members")
      .delete()
      .eq("user_id", u.id)
      .select("user_id")
      .maybeSingle();
    if (error) return await send(`❌ Gagal menghapus VIP: ${esc(error.message)}`);
    if (!deleted) return await send(`ℹ️ ${esc(email)} bukan VIP.`);

    await send(`🔒 VIP revoked: <code>${esc(email)}</code>`);
    return;
  }

  // ─── /vip_list ───
  if (text === "/vip_list") {
    const { data: members, error } = await supabase
      .from("vip_members")
      .select("user_id, added_at, added_by")
      .order("added_at", { ascending: false });
    if (error) return await send(`❌ Gagal baca VIP: ${esc(error.message)}`);
    if (!members?.length) return await send("<i>Belum ada VIP member aktif.</i>");

    const { data: userResp } = await supabase.auth.admin.listUsers();
    const emailOf = (uid) => userResp?.users?.find((u) => u.id === uid)?.email || uid.slice(0, 8);
    const lines = members
      .map((m) => {
        const date = m.added_at ? new Date(m.added_at).toISOString().slice(0, 10) : "?";
        const by = m.added_by ? ` · by ${esc(m.added_by)}` : "";
        return `⭐ <code>${esc(emailOf(m.user_id))}</code> — ${date}${by}`;
      })
      .join("\n");
    await send(`<b>👑 VIP Members Aktif (${members.length})</b>\n━━━━━━━━━━━━━━━\n${lines}`);
    return;
  }

  // ─── /stock_on | /stock_off <sku> ───
  if (text.startsWith("/stock_on ") || text.startsWith("/stock_off ")) {
    const on = text.startsWith("/stock_on ");
    const sku = text.slice(on ? 10 : 11).trim();
    const { error, data } = await supabase.from("products").update({ is_available: on }).eq("supplier_sku", sku).select("name");
    if (error || !data?.length) return await send(`❌ SKU <code>${esc(sku)}</code> tidak ditemukan`);
    await send(`${on ? "🟢" : "🔴"} <b>${esc(data[0].name)}</b> ${on ? "aktif" : "nonaktif"}`);
    return;
  }

  // ─── /game_on | /game_off <slug> ───
  if (text.startsWith("/game_on ") || text.startsWith("/game_off ")) {
    const on = text.startsWith("/game_on ");
    const slug = text.slice(on ? 9 : 10).trim();
    const { error, data } = await supabase.from("games").update({ is_active: on }).eq("slug", slug).select("name");
    if (error || !data?.length) return await send(`❌ Game <code>${esc(slug)}</code> tidak ditemukan`);
    await send(`${on ? "🟢" : "🔴"} Game <b>${esc(data[0].name)}</b> ${on ? "muncul di home" : "disembunyikan"}`);
    return;
  }

  if (text === "/saldo") {
    try {
      const saldo = await getSaldo();
      await send(`💰 <b>UniPlay Saldo:</b> ${fmtIDR(saldo)}`);
    } catch (e) {
      await send(`❌ Error cek saldo: <code>${esc(e.message)}</code>`);
    }
    return;
  }

  // ─── /cek_addgift & /cek_addon (CCH 11/12/2026) ───
  // Ringkasan Sky Gift yang belum DONE, dikelompokkan per gifter.
  //   /cek_addgift → belum di-add teman (+ tombol Friend Added per order)
  //   /cek_addon   → beli add-on open friendship (gifter perlu bakar candle)
  if (text === "/cek_addgift" || text === "/cek_addon") {
    const isAddon = text === "/cek_addon";
    const { data, error } = await supabase
      .from("orders")
      .select("id, order_code, product_name, created_at, custom_data, friend_added_at, scheduled_send_at")
      .eq("game_slug", "sky-via-gift")
      .in("status", ["paid", "fulfilling"])
      .order("created_at", { ascending: true });
    if (error) return await send(`❌ Query gagal: ${esc(error.message)}`);
    const rows = (data || []).filter((o) => {
      const cd = o.custom_data || {};
      if (isSharingMember({ ...o, game_slug: "sky-via-gift" })) return false; // di-add oleh lead, bukan gifter
      if (isAddon) return !!cd.addon_friendship_opened;
      return !o.friend_added_at && !cd.friend_preselected;
    });
    if (!rows.length) {
      return await send(isAddon ? "✅ Tidak ada add-on yang menunggu." : "✅ Semua order gift sudah di-add.");
    }
    if (isAddon) {
      const card = buildAddonCard(rows);
      return await send(card.text, { reply_markup: card.reply_markup });
    }
    const fmt = (iso) => iso
      ? new Date(iso).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(",", "")
      : "—";
    const shortCode = (c) => String(c || "").split("-").pop();
    const byGifter = {};
    for (const o of rows) {
      const g = o.custom_data?.gifter_code || "BELUM PILIH GIFTER";
      (byGifter[g] ||= []).push(o);
    }
    let msgText = isAddon
      ? `🕯️ <b>ADD ON LIST</b> — ${rows.length} order\n`
      : `👋 <b>NEED ADD LIST</b> — ${rows.length} order\n`;
    for (const g of Object.keys(byGifter).sort()) {
      msgText += `\n🎁 <b>${esc(g)}</b> (${byGifter[g].length})\n`;
      byGifter[g].forEach((o, i) => {
        const cd = o.custom_data || {};
        const item = String(o.product_name || "").replace(/^SKY GIFT \| /i, "");
        msgText += `${i + 1}. <b>${esc(cd.buyer_name || "-")}</b> · <code>${esc(cd.friend_code || "-")}</code>\n`;
        msgText += isAddon
          ? `    ${esc(item)} · ${esc(shortCode(o.order_code))}\n    Friend added: ${o.friend_added_at ? fmt(o.friend_added_at) : "❗ belum"} · Kirim: ${fmt(o.scheduled_send_at)}\n`
          : `    ${esc(item)} · ${esc(shortCode(o.order_code))} · ${fmt(o.created_at)}\n`;
      });
    }
    const extra = {};
    if (!isAddon) {
      // Tombol per order: sama dengan tombol "Friend Added" di kartu PAYMENT RECEIVED.
      extra.reply_markup = {
        inline_keyboard: rows
          .filter((o) => o.custom_data?.gifter_code)
          .slice(0, 50)
          .map((o) => [{
            text: `👋 Friend Added · ${shortCode(o.order_code)} ${o.custom_data?.buyer_name || ""}`.slice(0, 60),
            callback_data: `fa_list:${o.id}`,
          }]),
      };
    }
    await send(msgText, extra);
    return;
  }

  if (text === "/orders") {
    const { data } = await supabase
      .from("orders")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(5);
    if (!data?.length) {
      await send("<i>Belum ada order.</i>");
      return;
    }
    for (const o of data) {
      await send(fmtOrder(o));
    }
    return;
  }

  if (text === "/pending") {
    const { data } = await supabase
      .from("orders")
      .select("*")
      .in("status", ["pending_payment", "paid", "fulfilling", "failed"])
      // Heart yang sudah dibayar (kiriman harian berminggu-minggu, termasuk 28 order lama
      // hasil migrasi) dikelola di menu Heart / bot Heart — tidak memenuhi /pending.
      // Heart yang belum dibayar tetap tampil (tombol "Udah Bayar").
      // Joki Sky (supplier joki-sky, termasuk order lama migrasi) sama: dikelola menu Joki.
      .or("supplier.not.in.(heart,joki-sky),status.eq.pending_payment")
      .order("created_at", { ascending: false })
      .limit(10);
    if (!data?.length) {
      await send("<i>Semua order sudah done 🎉</i>");
      return;
    }
    for (const o of data) {
      const keyboard = o.status === "pending_payment"
        ? { inline_keyboard: [[
            { text: "✅ Udah Bayar", callback_data: `confirm_paid:${o.id}` },
            { text: "🚫 Cancel", callback_data: `cancel:${o.id}` },
          ]]}
        : o.status === "failed" && !isHeartOrder(o) && !isJokiOrder(o)
        ? { inline_keyboard: [[{ text: "🔁 Retry", callback_data: `retry:${o.id}` }]] }
        : undefined;
      const res = await send(fmtOrder(o), keyboard ? { reply_markup: keyboard } : {});
      if (res?.ok) orderMessageMap.set(o.id, res.result.message_id);
    }
    return;
  }

  // Fire the nightly balance prompt right now (manual trigger — useful
  // for testing, or when owner misses the 22:00 ping and wants to update
  // balances mid-day). markBalanceSent lives inside sendBalancePrompt via
  // the caller so a /saldocek followed by a reply works the same as the cron.
  if (text === "/saldocek" || text === "/saldo_cek") {
    await sendBalancePrompt();
    markBalanceSent();
    return;
  }

  // Debug: dump the raw ?action=gifters response so owner can forward it
  // to CCH and confirm whether rate_idr is present per gifter (needed by
  // the marketplace auto-pick). Temporary — remove once the shape is
  // verified in the wild.
  if (text === "/gifters_debug") {
    const res = await fetchGifters();
    if (!res) {
      await send("❌ fetchGifters returned null (check APPS_SCRIPT env)");
      return;
    }
    const sample = (res.gifters || []).slice(0, 3);
    await send(
      `🔍 <b>?action=gifters</b>\n` +
      `count: ${res.count ?? (res.gifters?.length ?? "?")}\n` +
      `fetched_at: ${esc(res.fetched_at || "?")}\n\n` +
      `<b>First 3 gifters (full keys):</b>\n` +
      `<pre>${esc(JSON.stringify(sample, null, 2))}</pre>\n\n` +
      `Cek apakah <b>rate_idr</b> ada di tiap row. Kalau ga ada → kabari CCH tambahin dari LPH GIFTER!E "RATE AKTIF".`
    );
    return;
  }

  if (text === "/pullsheet" || text === "/pull-sheet") {
    await send("⏳ Pulling pricelist dari Sheet…");
    const result = await pullPricelist();
    if (result.success) {
      await send(
        `✅ <b>Sheet sync done</b>\n` +
        `━━━━━━━━━━━━━━━\n` +
        `📥 Upserted: <b>${result.upserted}</b>\n` +
        `⚠️ Skipped: ${result.skipped}\n` +
        `🚫 Deactivated: ${result.deactivated}`
      );
    } else {
      await send(`❌ Pull failed: <code>${esc(result.message)}</code>`);
    }
    return;
  }

  if (text.startsWith("/status ")) {
    const code = text.slice(8).trim();
    const { data } = await supabase.from("orders").select("*").eq("order_code", code).single();
    if (!data) return await send(`❌ Order <code>${esc(code)}</code> not found`);
    await send(fmtOrder(data));
    return;
  }

  // Manual-payment approval. The customer transferred via PayPal or Wise and
  // sent the receipt to admin; this flips the order from pending_payment to
  // paid so poller.js picks it up and fulfill.js runs the supplier call.
  if (text.startsWith("/confirm ")) {
    const code = text.slice(9).trim();
    if (!code) return await send("Usage: <code>/confirm &lt;ORDER_CODE&gt;</code>");
    const { data: ord, error: qErr } = await supabase
      .from("orders")
      .select("*")
      .eq("order_code", code)
      .maybeSingle();
    if (qErr) return await send(`❌ Query failed: ${esc(qErr.message)}`);
    if (!ord) return await send(`❌ Order <code>${esc(code)}</code> not found`);
    // Keranjang: /confirm satu kode item = seluruh keranjang, lewat order-actions.
    if (ord.cart_id) {
      const r = await cartAction("confirm_paid", ord.id);
      return await send(
        r?.ok
          ? `✅ Keranjang <b>${esc(ord.cart_code)}</b> (${Number(ord.cart_size) || "?"} item) → <b>paid</b>\nTotal keranjang: ${fmtIDR(ord.cart_total_idr)} · ${esc(ord.payment_method)}`
          : `⚠ Keranjang <code>${esc(ord.cart_code)}</code>: ${esc(r?.message || "gagal")}`,
      );
    }
    // QRIS GoPay: a late payer can still be confirmed after the 60-min
    // expiry (same as the panel / confirm_paid button).
    const okStatuses = ord.payment_method === "qris_gopay" ? ["pending_payment", "expired"] : ["pending_payment"];
    if (!okStatuses.includes(ord.status)) {
      return await send(`⚠ Order <code>${esc(code)}</code> status = <b>${ord.status}</b>, bukan pending_payment. Skip.`);
    }
    const { data: upd, error: uErr } = await supabase
      .from("orders")
      .update({ status: "paid", paid_at: new Date().toISOString() })
      .eq("id", ord.id)
      .in("status", okStatuses)
      .select("id");
    if (uErr) return await send(`❌ Update failed: ${esc(uErr.message)}`);
    if (!upd?.length) return await send(`⚠ Order <code>${esc(code)}</code> sudah berubah status. Skip.`);
    await send(
      `✅ Order <b>${esc(code)}</b> → <b>paid</b>\n` +
        `Method: ${ord.payment_method} · ${fmtIDR(ord.total_idr)}\n` +
        `Auto-fulfill triggered.`,
    );
    return;
  }

  // /refund <order_code> — shortcut that opens the same mode-pick dialog
  // the REFUND button on a done/failed card shows. Lets admin refund an
  // older order whose original Telegram message has scrolled out of reach.
  if (text.startsWith("/refund ")) {
    const code = text.slice(8).trim();
    if (!code) return await send("Usage: <code>/refund &lt;ORDER_CODE&gt;</code>");
    const { data: order } = await supabase
      .from("orders")
      .select("*")
      .eq("order_code", code)
      .maybeSingle();
    if (!order) return await send(`❌ Order <code>${esc(code)}</code> not found`);
    const slashBlock = refundMethodBlock(order);
    if (slashBlock) {
      return await send(`⚠ ${esc(slashBlock)}.`);
    }
    if (!["done", "failed"].includes(order.status)) {
      return await send(`⚠ Status <b>${order.status}</b> — refund hanya buat <b>done</b>/<b>failed</b>.`);
    }
    if (order.refunded_at) {
      return await send(`⚠ Sudah di-refund (${order.refund_mode}) ${new Date(order.refunded_at).toLocaleString("id-ID")} by ${esc(order.refunded_by || "?")}`);
    }
    if (isPaypalRefund(order)) {
      const pick = paypalRefundPick(order);
      const sent = await send(pick.text, { reply_markup: pick.keyboard });
      if (sent?.ok) orderMessageMap.set(order.id, sent.result.message_id);
      return;
    }
    const canWallet = !!order.user_id;
    const walletBtn = canWallet
      ? { text: "👛 Ke Wallet", callback_data: `refund_confirm:${order.id}:wallet` }
      : { text: "👛 Ke Wallet (guest ✗)", callback_data: `refund_noop:${order.id}:nouser` };
    const keyboard = {
      inline_keyboard: [
        [walletBtn, { text: "📤 Manual", callback_data: `refund_confirm:${order.id}:manual` }],
        [{ text: "◀ Batal", callback_data: `refund_cancel:${order.id}` }],
      ],
    };
    const { fee: slashFee, net: slashNet } = refundBreakdown(order);
    const result = await send(
      `💸 <b>PILIH MODE REFUND</b>\n\n${fmtOrder(order)}\n\n` +
        `Total: ${fmtIDR(order.total_idr)} · Potongan fee: ${fmtIDR(slashFee)} · Bersih: <b>${fmtIDR(slashNet)}</b>\n\n` +
        `• <b>Wallet</b>: saldo user ditambah ${fmtIDR(slashNet)} otomatis\n` +
        `• <b>Manual</b>: kamu transfer ${fmtIDR(slashNet)} (bersih) ke user via WA, bot tandai refunded` +
        (canWallet ? "" : `\n\n<i>⚠️ Order guest (tanpa akun) — wallet mode nggak bisa.</i>`),
      { reply_markup: keyboard },
    );
    if (result?.ok) orderMessageMap.set(order.id, result.result.message_id);
    return;
  }
}

// ─────────────────────────────────────────────
// Long polling loop
// ─────────────────────────────────────────────
let lastUpdateId = 0;

async function pollUpdates() {
  try {
    const res = await fetch(`${API}/getUpdates?offset=${lastUpdateId + 1}&timeout=25`);
    const data = await res.json();
    if (!data.ok) return;

    for (const update of data.result) {
      lastUpdateId = update.update_id;

      try {
        if (update.message) {
          // Only accept from configured chat id
          if (String(update.message.chat.id) !== String(CHAT_ID)) {
            console.warn("Ignoring message from unauthorized chat:", update.message.chat.id);
            continue;
          }
          await handleCommand(update.message);
        }
        if (update.callback_query) {
          if (String(update.callback_query.from.id) !== String(CHAT_ID)) {
            await answerCallback(update.callback_query.id, "Unauthorized");
            continue;
          }
          await handleCallback(update.callback_query);
        }
      } catch (e) {
        console.error("Update handler error:", e);
      }
    }
  } catch (e) {
    // network error — swallow and retry
  }
}

export async function startBot() {
  if (!TG_BOT_ENABLED) {
    console.log("🔕 Telegram bot dimatikan (TG_BOT_ENABLED=false) — semua lewat admin panel");
    // Pengingat saldo real 22:00 WIB pindah ke panel (Peringatan + notif HP).
    try {
      startNightlyBalance(() =>
        recordAlert("🌙 Waktunya input saldo real malam ini\nBuka Saldo → Input saldo real (gifter, login, roblox).", {
          kind: "saldo_real",
          level: "important",
          title: "🌙 Waktunya input saldo real",
        }),
      );
    } catch (e) {
      console.error("startNightlyBalance failed, continuing:", e?.message || e);
    }
    return;
  }
  if (!TOKEN || !CHAT_ID) {
    console.warn("⚠️  Telegram bot NOT started — TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID missing");
    return;
  }
  console.log("🤖 Telegram bot started (long polling)");

  // The "Worker Online" ping is best-effort. A ConnectTimeoutError here
  // used to throw past the long-poll loop setup below, leaving the bot
  // deaf to every command until the next restart (#32). Keep the message
  // if Telegram is reachable, but never let its failure block startup.
  try {
    await send("🚀 <b>Skyra Worker Online</b> — ready to process orders");
  } catch (e) {
    console.error("TG start ping failed, continuing:", e?.message || e);
  }

  // Nightly 22:00 WIB balance-check prompt + reply parser. Same guard
  // reason as above — a transient import-time network issue shouldn't
  // leave the bot running without its nightly job armed.
  try {
    startNightlyBalance(sendBalancePrompt);
  } catch (e) {
    console.error("startNightlyBalance failed, continuing:", e?.message || e);
  }

  // Infinite long-poll loop. pollUpdates has its own try/catch inside;
  // the tg() retry layer absorbs transient failures. We still guard the
  // outer await so an unforeseen reject can't kill the loop.
  (async function loop() {
    while (true) {
      try {
        await pollUpdates();
      } catch (e) {
        console.error("pollUpdates loop error:", e?.message || e);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  })();
}
