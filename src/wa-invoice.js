// ═══════════════════════════════════════════════════════════
// "Send invoice via WhatsApp" link for the Telegram DONE card.
//
// Telegram caps inline-button URLs at 256 bytes, so the full thank-you
// template (owner's WA text, 10/12/2026) can't ride in ?text=. Instead the
// button points at api.skyra.id/wa/<code>?s=<sig>; this handler looks the
// order up and 302s to wa.me with the full text. The HMAC stops anyone who
// only knows an order code from being redirected to the buyer's number.
// ═══════════════════════════════════════════════════════════
import crypto from "node:crypto";
import { supabase } from "./supabase.js";

const SITE_URL = process.env.PUBLIC_SITE_URL || "https://skyra.id";
const VPS_ORIGIN = process.env.PUBLIC_VPS_ORIGIN || "https://api.skyra.id";

function secret() {
  return process.env.WA_LINK_SECRET || process.env.TELEGRAM_BOT_TOKEN || "";
}

export function waDigits(raw) {
  const digitsOnly = String(raw || "").replace(/\D/g, "");
  if (!digitsOnly) return "";
  const normalized = digitsOnly.startsWith("0") ? "62" + digitsOnly.slice(1) : digitsOnly;
  return normalized.length >= 8 ? normalized : "";
}

export function waInvoiceSig(orderCode) {
  return crypto.createHmac("sha256", secret()).update(`wa:${orderCode}`).digest("hex").slice(0, 16);
}

export function buildInvoiceText(orderCode) {
  return (
    `✅ *ORDER COMPLETED*\n` +
    `Order ${orderCode}\n` +
    `Detail: ${SITE_URL}/order/${orderCode}\n\n` +
    `Thank you for shopping at Skyra Store 🩵\n\n` +
    `Community: https://chat.whatsapp.com/DNmxbz4SPgU73GVwkUCRzR\n` +
    `Channel: https://whatsapp.com/channel/0029VbE1EM1KAwEt9HgcmX3I\n` +
    `Instagram: @skyra_store2\n\n` +
    `We look forward to serving you again 🩵`
  );
}

// Short link for the Telegram button (well under 256 bytes).
export function invoiceLinkFor(order) {
  if (!waDigits(order.phone) || !secret()) return null;
  return `${VPS_ORIGIN}/wa/${encodeURIComponent(order.order_code)}?s=${waInvoiceSig(order.order_code)}`;
}

export async function handleWaInvoice(res, url) {
  const code = decodeURIComponent(url.pathname.slice("/wa/".length));
  const sig = url.searchParams.get("s") || "";
  const want = waInvoiceSig(code);
  const ok =
    secret() &&
    sig.length === want.length &&
    crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  if (!ok) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Link tidak valid");
  }
  const { data: order } = await supabase
    .from("orders")
    .select("order_code, phone")
    .eq("order_code", code)
    .maybeSingle();
  const digits = waDigits(order?.phone);
  if (!digits) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Nomor WA pembeli tidak ada");
  }
  const target = `https://wa.me/${digits}?text=${encodeURIComponent(buildInvoiceText(order.order_code))}`;
  res.writeHead(302, { Location: target, "Cache-Control": "no-store" });
  return res.end();
}
