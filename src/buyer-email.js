// ═══════════════════════════════════════════════════════════
// Email pembeli (Resend) — bagian MURNI: tanpa I/O, tanpa env.
//
//   decideEvent(order, { now, startAt })  → email apa yang jatuh tempo
//   buildEmail(order, event, variant)     → { subject, html, text }
//
// Semua teks yang dilihat pembeli BAHASA INGGRIS. Email TIDAK PERNAH memuat
// modal, laba, nama supplier, catatan internal, nomor HP, password, atau
// kredensial Joki: dari custom_data hanya result_code / result_type /
// result_customer_name yang dibaca.
// Pengiriman + klaim + batas harian ada di src/email-outbox.js.
// ═══════════════════════════════════════════════════════════

import { resultTypeForSlug } from "./result-code.js";

export const EVENT_COLUMN = {
  paid: "email_paid_sent_at",
  done: "email_done_sent_at",
  fail: "email_fail_sent_at",
};

// Kejadian lebih tua dari ini tidak dikirimi email lagi (batas coba ulang).
export const MAX_EVENT_AGE_MS = 24 * 60 * 60 * 1000;
// Voucher / token PLN: tunggu result_code paling lama segini setelah done.
export const RESULT_CODE_WAIT_MS = 10 * 60 * 1000;
// Email "paid" ditahan sebentar supaya order yang langsung done (auto-fulfill)
// hanya menerima email "completed".
export const PAID_GRACE_MS = 60 * 1000;
// 'failed' tanpa refund tidak punya cap waktu sendiri → batas atasnya dari
// paid_at: order yang dibayar lebih lama dari ini tidak dikirimi "not completed".
export const FAIL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_SITE_URL = "https://skyra.id";
export const DEFAULT_SUPPORT_WA = "+62 851-8334-6300";

const EMAIL_RE = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"'()[\]\\]+\.[^\s@<>,;:"'()[\]\\.]{2,}$/;

export function cleanEmail(raw) {
  const e = String(raw ?? "").trim();
  if (!e || e.length > 254 || !EMAIL_RE.test(e) || e.includes("..")) return null;
  // Karakter kontrol, "?" (bukan alamat pembeli yang wajar; rawan disalahgunakan),
  // dan domain yang diawali titik.
  if (/[\u0000-\u001f\u007f?]/.test(e) || e.slice(e.lastIndexOf("@") + 1).startsWith(".")) return null;
  return e;
}

const ms = (v) => {
  if (!v) return NaN;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
};

export function waitsForResultCode(order) {
  return resultTypeForSlug(order?.game_slug) !== null;
}

const resultCodeOf = (order) => {
  const c = order?.custom_data?.result_code;
  return typeof c === "string" || typeof c === "number" ? String(c).trim() : "";
};

// Order yang tidak pernah dikirimi email, apa pun statusnya:
//  - order manual (WA/IG, order_source 'manual') — bukan order di skyra.id;
//  - order lama hasil migrasi/sinkron Heart & Joki (custom_data.legacy_record_id).
export function isExcludedOrder(order) {
  if (!order) return true;
  if (order.order_source === "manual") return true;
  if (order.custom_data && order.custom_data.legacy_record_id) return true;
  return false;
}

/**
 * Email apa yang jatuh tempo untuk order ini?
 * Return { event: "paid"|"done"|"fail", variant, to } atau { event: null, reason }.
 * `invalidEmail: true` = ada kejadian yang jatuh tempo tetapi alamatnya tidak
 * valid (pemanggil menandainya selesai tanpa mengirim).
 *
 * startAt (ms) WAJIB: kejadian sebelum startAt tidak pernah dikirimi email —
 * inilah yang mencegah ~1.800 order lama dikirimi email saat pertama deploy.
 */
export function decideEvent(order, { now, startAt, paidGraceMs = PAID_GRACE_MS } = {}) {
  const none = (reason) => ({ event: null, reason });
  if (!order || !order.order_code) return none("no_order");
  if (!Number.isFinite(now) || !Number.isFinite(startAt)) return none("no_clock");
  if (isExcludedOrder(order)) return none("excluded");

  const status = String(order.status || "");
  const paidAt = ms(order.paid_at);
  let event = null;
  let variant = null;

  if (status === "refunded" || (status === "failed" && order.refunded_at)) {
    if (order.email_fail_sent_at) return none("already_sent");
    const at = ms(order.refunded_at);
    if (!Number.isFinite(at)) return none("no_event_time");
    if (at < startAt) return none("before_start");
    if (now - at > MAX_EVENT_AGE_MS) return none("too_old");
    event = "fail";
    variant = "refunded";
  } else if (status === "failed") {
    if (order.email_fail_sent_at) return none("already_sent");
    // 'failed' tidak punya cap waktu sendiri → dibatasi lewat paid_at: hanya
    // order yang DIBAYAR setelah fitur hidup. Order yang tidak pernah dibayar
    // tidak dikirimi email.
    if (!Number.isFinite(paidAt)) return none("never_paid");
    if (paidAt < startAt) return none("before_start");
    if (now - paidAt > FAIL_MAX_AGE_MS) return none("too_old");
    event = "fail";
    variant = "failed";
  } else if (status === "done") {
    if (order.email_done_sent_at) return none("already_sent");
    const at = ms(order.fulfilled_at);
    if (!Number.isFinite(at)) return none("no_event_time");
    if (at < startAt) return none("before_start");
    if (now - at > MAX_EVENT_AGE_MS) return none("too_old");
    if (waitsForResultCode(order) && !resultCodeOf(order) && now - at < RESULT_CODE_WAIT_MS) return none("waiting_result_code");
    event = "done";
  } else if (status === "paid" || status === "fulfilling") {
    if (order.email_paid_sent_at) return none("already_sent");
    // Sudah pernah dikirimi completed/failed (order dibuka lagi / di-retry) →
    // jangan susulkan "payment received".
    if (order.email_done_sent_at || order.email_fail_sent_at) return none("later_event_sent");
    if (!Number.isFinite(paidAt)) return none("no_event_time");
    if (paidAt < startAt) return none("before_start");
    if (now - paidAt > MAX_EVENT_AGE_MS) return none("too_old");
    if (now - paidAt < paidGraceMs) return none("paid_grace");
    event = "paid";
  } else {
    return none("status");
  }

  const to = cleanEmail(order.email);
  if (!to) return { event, variant, to: null, invalidEmail: true, reason: "invalid_email" };
  return { event, variant, to };
}

// Waktu kejadian (ms) untuk batas coba ulang (24 jam; 'failed' tanpa refund:
// FAIL_MAX_AGE_MS sejak paid_at karena tidak punya cap waktu sendiri).
export function eventTimeMs(order, event) {
  if (event === "paid") return ms(order.paid_at);
  if (event === "done") return ms(order.fulfilled_at);
  const r = ms(order.refunded_at);
  return Number.isFinite(r) ? r : ms(order.paid_at);
}

// ───────────────────────── template ─────────────────────────

const HTML_ENT = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => HTML_ENT[c]);
const oneLine = (v, max = 200) => String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export const fmtIDR = (n) => "Rp" + Math.round(Number(n || 0)).toLocaleString("id-ID");

export function orderUrl(order, siteUrl = DEFAULT_SITE_URL) {
  return `${String(siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, "")}/order/${encodeURIComponent(String(order.order_code || ""))}`;
}

export function resultLabel(order) {
  const t = String(order?.custom_data?.result_type || "");
  if (t === "voucher_code") return "Your voucher code";
  if (t === "pln_token") return "Your PLN token";
  // Game lain kadang menyimpan referensi supplier di result_code → JANGAN ditampilkan.
  return "";
}

function productLine(order) {
  const game = oneLine(order.game_name);
  const product = oneLine(order.product_name);
  return [game, product].filter(Boolean).join(" — ") || "Order";
}

const FOOTER_1 = "Skyra Store · skyra.id";
const FOOTER_2 = "You received this email because this address was used for an order on skyra.id.";

function layout({ heading, introHtml, rowsHtml, extraHtml, url, button, outroHtml }) {
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escHtml(heading)}</title></head>` +
    `<body style="margin:0;padding:0;background:#f2f4f8;font-family:Arial,Helvetica,sans-serif;color:#1c2333;">` +
    `<div style="max-width:560px;margin:0 auto;padding:16px;">` +
    `<div style="background:#091840;color:#ffffff;padding:18px 24px;border-radius:12px 12px 0 0;font-size:20px;font-weight:bold;">Skyra Store</div>` +
    `<div style="background:#ffffff;padding:24px;border-radius:0 0 12px 12px;font-size:15px;line-height:1.55;">` +
    `<h1 style="margin:0 0 12px;font-size:19px;color:#091840;">${escHtml(heading)}</h1>` +
    introHtml +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0;">${rowsHtml}</table>` +
    (extraHtml || "") +
    `<p style="margin:20px 0;"><a href="${escHtml(url)}" style="display:inline-block;background:#091840;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:bold;">${escHtml(button)}</a></p>` +
    `<p style="margin:0 0 12px;font-size:13px;color:#5b6475;">Or open this link: <a href="${escHtml(url)}" style="color:#091840;word-break:break-all;">${escHtml(url)}</a></p>` +
    (outroHtml || "") +
    `</div>` +
    `<div style="padding:16px 8px;font-size:12px;line-height:1.5;color:#7a8394;text-align:center;">${escHtml(FOOTER_1)}<br>${escHtml(FOOTER_2)}</div>` +
    `</div></body></html>`
  );
}

const row = (label, value) =>
  `<tr><td style="padding:6px 0;color:#5b6475;font-size:14px;vertical-align:top;width:40%;">${escHtml(label)}</td>` +
  `<td style="padding:6px 0;font-weight:bold;font-size:14px;vertical-align:top;word-break:break-word;">${escHtml(value)}</td></tr>`;
const para = (text) => `<p style="margin:0 0 12px;">${escHtml(text)}</p>`;

/**
 * Bangun email untuk satu kejadian. event: "paid" | "done" | "fail";
 * variant (khusus fail): "failed" | "refunded".
 */
// cartItems (khusus event "paid", order = baris PERTAMA keranjang): semua baris keranjang
// ({ order_code, product_name, qty, total_idr }) → SATU email "payment received" yang
// mendaftar tiap item; total = cart_total_idr (nominal satu pembayaran itu).
export function buildEmail(order, event, variant = null, { siteUrl = DEFAULT_SITE_URL, supportWa = DEFAULT_SUPPORT_WA, cartItems = null } = {}) {
  if (event === "paid" && Array.isArray(cartItems) && cartItems.length > 0) return buildCartPaidEmail(order, cartItems, { siteUrl });
  const code = oneLine(order.order_code, 60);
  const product = productLine(order);
  const url = orderUrl(order, siteUrl);
  const qty = Math.max(1, Math.round(Number(order.qty) || 1));
  const footerText = `\n\n${FOOTER_1}\n${FOOTER_2}`;

  if (event === "paid") {
    const total = fmtIDR(order.total_idr);
    const next = "We are processing your order. You can follow the status on the order page.";
    const intro = "Thank you for your order! We have received your payment.";
    return {
      subject: `Payment received — order ${code}`,
      html: layout({
        heading: "Payment received",
        introHtml: para(intro),
        rowsHtml: row("Order code", code) + row("Item", product) + row("Quantity", String(qty)) + row("Total paid", total),
        url,
        button: "View your order",
        outroHtml: para(next),
      }),
      text: `Payment received\n\n${intro}\n\nOrder code: ${code}\nItem: ${product}\nQuantity: ${qty}\nTotal paid: ${total}\n\n${next}\n\nView your order: ${url}${footerText}`,
    };
  }

  if (event === "done") {
    const label = resultLabel(order);
    const resultCode = label ? resultCodeOf(order) : "";
    const customer = resultCode && order.custom_data?.result_type === "pln_token" ? oneLine(order.custom_data?.result_customer_name, 120) : "";
    const keep = "Keep this code private. Do not share it with anyone.";
    // Voucher / token PLN yang kodenya belum ada setelah masa tunggu: jangan bilang
    // "completed" seolah kodenya sudah terkirim.
    const codePending = !resultCode && waitsForResultCode(order);
    const intro = codePending
      ? `Your payment has been processed and your ${order.custom_data?.result_type === "pln_token" || resultTypeForSlug(order.game_slug) === "pln_token" ? "token" : "code"} is being prepared. We will email it to you as soon as it is ready. If you have not received it within 15 minutes, please contact us with your order code.`
      : "Good news! Your order has been completed.";
    const codeHtml = resultCode
      ? `<div style="margin:16px 0;padding:16px;border:2px dashed #091840;border-radius:10px;background:#f5f7fc;text-align:center;">` +
        `<div style="font-size:13px;color:#5b6475;margin-bottom:6px;">${escHtml(label)}</div>` +
        `<div style="font-family:'Courier New',Courier,monospace;font-size:20px;font-weight:bold;letter-spacing:1px;color:#091840;word-break:break-all;">${escHtml(resultCode)}</div>` +
        (customer ? `<div style="font-size:13px;color:#5b6475;margin-top:8px;">Customer name: ${escHtml(customer)}</div>` : "") +
        `<div style="font-size:12px;color:#5b6475;margin-top:10px;">${escHtml(keep)}</div>` +
        `</div>`
      : "";
    const codeText = resultCode ? `\n\n${label}: ${resultCode}${customer ? `\nCustomer name: ${customer}` : ""}\n${keep}` : "";
    const heading = codePending ? "Your order is being prepared" : "Order completed";
    return {
      subject: codePending ? `Order update — order ${code}` : `Order completed — order ${code}`,
      html: layout({
        heading,
        introHtml: para(intro),
        rowsHtml: row("Order code", code) + row("Item", product),
        extraHtml: codeHtml,
        url,
        button: "View your order",
        outroHtml: para("Thank you for shopping at Skyra Store."),
      }),
      text: `${heading}\n\n${intro}\n\nOrder code: ${code}\nItem: ${product}${codeText}\n\nView your order: ${url}\n\nThank you for shopping at Skyra Store.${footerText}`,
    };
  }

  if (event === "fail") {
    const refunded = variant === "refunded";
    const line = refunded
      ? "Your order has been refunded. If you paid with Skyra Wallet, the balance is already back in your wallet; otherwise we will contact you about the transfer."
      : "We could not complete your order. If you have already paid, we will contact you about a refund or a retry.";
    const help = `Reply to this email or contact us on WhatsApp ${oneLine(supportWa, 40) || DEFAULT_SUPPORT_WA}.`;
    return {
      subject: refunded ? `Order refunded — order ${code}` : `Order not completed — order ${code}`,
      html: layout({
        heading: refunded ? "Order refunded" : "Order not completed",
        introHtml: para(line),
        rowsHtml: row("Order code", code) + row("Item", product),
        url,
        button: "View your order",
        outroHtml: para(help),
      }),
      text: `${refunded ? "Order refunded" : "Order not completed"}\n\n${line}\n\nOrder code: ${code}\nItem: ${product}\n\nView your order: ${url}\n\n${help}${footerText}`,
    };
  }

  throw new Error(`buildEmail: event tidak dikenal (${event})`);
}

function buildCartPaidEmail(order, cartItems, { siteUrl }) {
  const code = oneLine(order.cart_code || order.order_code, 60);
  const url = orderUrl({ order_code: code }, siteUrl);
  // A cart may hold items of several games: the game is then named on every item line.
  const games = [...new Set(cartItems.map((it) => oneLine(it.game_name || order.game_name)).filter(Boolean))];
  const mixed = games.length > 1;
  const game = mixed ? `${games.length} games` : games[0] || oneLine(order.game_name) || "Order";
  const items = cartItems.map((it) => {
    const qty = Math.max(1, Math.round(Number(it.qty) || 1));
    const g = mixed ? oneLine(it.game_name) : "";
    return { label: `${g ? `${g} — ` : ""}${oneLine(it.product_name) || "Item"}${qty > 1 ? ` × ${qty}` : ""}`, total: fmtIDR(it.total_idr) };
  });
  const total = fmtIDR(order.cart_total_idr ?? cartItems.reduce((n, it) => n + (Number(it.total_idr) || 0), 0));
  const intro = "Thank you for your order! We have received your payment.";
  const next = "We are processing your items. Each item is completed separately; you can follow the status on the order page.";
  const count = `${items.length} item${items.length === 1 ? "" : "s"}`;
  return {
    subject: `Payment received — order ${code}`,
    html: layout({
      heading: "Payment received",
      introHtml: para(intro),
      rowsHtml:
        row("Order code", code) + row("Game", game) + row("Items", count) +
        items.map((it, i) => row(`Item ${i + 1}`, `${it.label} — ${it.total}`)).join("") +
        row("Total paid", total),
      url,
      button: "View your order",
      outroHtml: para(next),
    }),
    text:
      `Payment received\n\n${intro}\n\nOrder code: ${code}\nGame: ${game}\nItems: ${count}\n` +
      items.map((it, i) => `Item ${i + 1}: ${it.label} — ${it.total}`).join("\n") +
      `\nTotal paid: ${total}\n\n${next}\n\nView your order: ${url}\n\n${FOOTER_1}\n${FOOTER_2}`,
  };
}
