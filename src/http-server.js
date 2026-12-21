// ═══════════════════════════════════════════════════════════
// Skyra-sync HTTP server
//
// Two public endpoints (both mounted on the same process as the poller so
// the shared Supabase client is reused):
//
//   POST /ipaymu/create  — called by skyra.id Edge Function with HMAC.
//                          Builds and signs an iPaymu v2 payment request,
//                          returns the hosted URL + sessionId to Edge.
//   POST /ipaymu/notify  — called by iPaymu with webhook payload.
//                          Re-verifies the trx with iPaymu's transaction
//                          API, updates the order row, fires Telegram.
//
// Minimal — Node built-in http, no framework. Everything the VPS already
// needs (supabase client, telegram helpers, iPaymu client) ships in this
// repo so there are no new runtime deps.
// ═══════════════════════════════════════════════════════════

import http from "node:http";
import { reviveServiceQueue } from "./revive-service-queue.js";
import crypto from "node:crypto";
import { URL } from "node:url";
import { supabase } from "./supabase.js";
import { createPayment, fetchTransaction, mapIpaymuStatus } from "./ipaymu.js";
import { inquiryPayment, getDTU, getVoucher, getPPOB } from "./uniplay.js";
import { resolveUniplayItem } from "./uniplay-resolver.js";
import { notifyAdmin } from "./telegram.js";
import { handleWaInvoice } from "./wa-invoice.js";
import { handleAdminAction } from "./admin-api.js";
import { handleWorkerAction } from "./heart/api.js";
import { handleJokiWorkerAction, handleJokiBuyer } from "./joki/api.js";
import { makeGopayNotifyHandler } from "./gopay-notify.js";
import { makePaypalNotifyHandler, makePaypalStore } from "./paypal-notify.js";
import { ORDER_ACTIONS, runOrderAction } from "./order-actions.js";
import { ipaymuTransition } from "./ipaymu-transition.js";
import { reclaimVoucherOnRevive } from "./voucher-claims.js";
import { handleMirrorRequest } from "./image-mirror.js";

const PORT = Number(process.env.HTTP_PORT || 3001);
const BRIDGE_SECRET = process.env.GATEWAY_BRIDGE_SECRET || "";
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5-minute window

// Shared secret for /client-error forwarding from the marketplace edge.
// Keeps the endpoint from being a public open relay to the admin's
// Telegram inbox. Env: CLIENT_ERROR_SECRET on BOTH sides.
const CLIENT_ERROR_SECRET = process.env.CLIENT_ERROR_SECRET || "";

function sha256Base64(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("base64");
}

function hmacSha256Base64(key, input) {
  return crypto.createHmac("sha256", key).update(input, "utf8").digest("base64");
}

function timingSafeEqualStr(a, b) {
  try {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function respond(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function verifyBridgeSignature(req, bodyStr) {
  if (!BRIDGE_SECRET) return { ok: false, reason: "bridge secret not set" };
  const sig = req.headers["signature"] || "";
  const reqId = req.headers["request-id"] || "";
  const ts = req.headers["request-timestamp"] || "";
  if (!sig || !reqId || !ts) return { ok: false, reason: "missing signature headers" };
  const tsMs = Date.parse(String(ts));
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > MAX_CLOCK_SKEW_MS) {
    return { ok: false, reason: "stale request timestamp" };
  }
  const digest = sha256Base64(bodyStr);
  const raw = [
    `Request-Id:${reqId}`,
    `Request-Timestamp:${ts}`,
    `Digest:${digest}`,
  ].join("\n");
  const expected = `HMACSHA256=${hmacSha256Base64(BRIDGE_SECRET, raw)}`;
  return timingSafeEqualStr(expected, String(sig))
    ? { ok: true }
    : { ok: false, reason: "signature mismatch" };
}

async function handleIpaymuCreate(req, res) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr);
  if (!auth.ok) {
    console.warn(`[ipaymu/create] rejected: ${auth.reason}`);
    return respond(res, 401, { error: auth.reason });
  }

  let payload;
  try {
    payload = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { error: "invalid JSON body" });
  }

  if (!payload.orderCode || !payload.grossAmount || !payload.paymentMethod || !payload.paymentChannel) {
    return respond(res, 400, { error: "missing orderCode / grossAmount / paymentMethod / paymentChannel" });
  }

  const origin = process.env.PUBLIC_WEB_ORIGIN || "https://skyra.id";
  try {
    const result = await createPayment({
      orderCode: payload.orderCode,
      grossAmount: payload.grossAmount,
      itemName: payload.itemName,
      customerName: payload.customerName,
      customerEmail: payload.customerEmail,
      customerPhone: payload.customerPhone,
      paymentMethod: payload.paymentMethod,
      paymentChannel: payload.paymentChannel,
      returnUrl: payload.returnUrl || `${origin}/order/${payload.orderCode}`,
      notifyUrl: `${process.env.PUBLIC_VPS_ORIGIN || "https://api.skyra.id"}/ipaymu/notify`,
    });
    return respond(res, 200, {
      paymentUrl: result.paymentUrl,
      sessionId: result.sessionId,
      reference: payload.orderCode,
    });
  } catch (err) {
    console.error("[ipaymu/create] error:", err?.message || err);
    return respond(res, 502, { error: String(err?.message || err) });
  }
}

async function handleIpaymuNotify(req, res) {
  const bodyStr = await readBody(req);

  // Accept both JSON and form-urlencoded; iPaymu has used both over time.
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  let payload = {};
  try {
    if (ct.includes("application/json")) {
      payload = JSON.parse(bodyStr || "{}");
    } else {
      const params = new URLSearchParams(bodyStr);
      payload = Object.fromEntries(params.entries());
    }
  } catch (e) {
    console.warn("[ipaymu/notify] could not parse body:", e?.message || e);
    return respond(res, 400, { error: "invalid body" });
  }

  const trxId = payload.trx_id || payload.TransactionId || payload.transactionId;
  const referenceId = payload.reference_id || payload.ReferenceId || payload.referenceId;
  if (!trxId && !referenceId) {
    console.warn("[ipaymu/notify] missing trx_id / reference_id in payload", payload);
    return respond(res, 400, { error: "missing trx_id or reference_id" });
  }

  // iPaymu's classic webhook is not cryptographically signed. Confirm the
  // transaction by calling iPaymu back — anyone spoofing this endpoint
  // without a live trx will get rejected here.
  let trxDetail = null;
  if (trxId) {
    try {
      trxDetail = await fetchTransaction(trxId);
    } catch (e) {
      console.warn("[ipaymu/notify] fetchTransaction failed:", e?.message || e);
    }
  }
  if (!trxDetail) {
    console.warn(`[ipaymu/notify] trx ${trxId} not found on iPaymu — refusing`);
    return respond(res, 404, { error: "transaction not found on iPaymu" });
  }

  // Only trust the reference iPaymu itself reports for this trx. Falling
  // back to the payload's reference_id let a caller pair a real (cheap)
  // trx with someone else's order code.
  const orderCode = trxDetail.referenceId;
  if (!orderCode) {
    return respond(res, 400, { error: "no referenceId in trx detail" });
  }

  const newStatus = mapIpaymuStatus(trxDetail);
  if (!newStatus) {
    const rawPair = `desc="${trxDetail.statusDesc || ""}" code=${trxDetail.statusCode === null ? "null" : trxDetail.statusCode}`;
    console.log(`[ipaymu/notify] unmapped status ${rawPair} for ${orderCode}`);
    // Page the owner instead of silently dropping: an unknown status
    // means iPaymu changed something and the next legit payment would
    // sit as pending_payment until someone noticed.
    try {
      await notifyAdmin(
        `⚠️ <b>iPaymu status unmapped</b>\n\n` +
          `Order: <code>${orderCode}</code>\n` +
          `Trx id: <code>${trxId}</code>\n` +
          `StatusDesc: <code>${trxDetail.statusDesc || "(empty)"}</code>\n` +
          `StatusCode: <code>${trxDetail.statusCode === null ? "null" : trxDetail.statusCode}</code>\n\n` +
          `Order was not updated. Add this code/desc to <code>mapIpaymuStatus</code>.`,
      );
    } catch (e) {
      console.warn("[ipaymu/notify] notifyAdmin failed:", e?.message || e);
    }
    return respond(res, 200, { ok: true, info: "unmapped status" });
  }

  const { data: order, error: fetchErr } = await supabase
    .from("orders")
    .select("id, status, order_code, game_slug, custom_data, voucher_code, voucher_discount_idr, total_idr, refunded_at, user_id")
    .eq("order_code", orderCode)
    .single();

  if (fetchErr || !order) {
    console.warn(`[ipaymu/notify] order ${orderCode} not found`);
    return respond(res, 404, { error: "order not found" });
  }

  // A paid callback must carry at least the order total. Anything less
  // is refused and paged to the owner instead of fulfilling for free.
  // 1% slack covers a net-of-MDR figure (iPaymu's own fee is ≤0.7%);
  // amount 0 means the field was missing — don't block real payments on
  // that, the reference check above already ties trx ↔ order.
  const paidAmt = Number(trxDetail.amount || 0);
  const orderTotal = Number(order.total_idr || 0);
  if (newStatus === "paid" && paidAmt > 0 && paidAmt + Math.ceil(orderTotal * 0.01) < orderTotal) {
    console.warn(`[ipaymu/notify] amount mismatch for ${orderCode}: paid ${trxDetail.amount} < total ${order.total_idr}`);
    try {
      await notifyAdmin(
        `🚨 <b>iPaymu: nominal nggak cocok</b>\n\n` +
          `Order: <code>${orderCode}</code>\n` +
          `Trx id: <code>${trxId}</code>\n` +
          `Dibayar: Rp${Number(trxDetail.amount || 0).toLocaleString("id-ID")} · Total order: Rp${Number(order.total_idr || 0).toLocaleString("id-ID")}\n\n` +
          `Order TIDAK diubah jadi paid. Cek di dashboard iPaymu.`,
      );
    } catch (e) {
      console.warn("[ipaymu/notify] notifyAdmin failed:", e?.message || e);
    }
    return respond(res, 409, { error: "amount mismatch" });
  }

  // Mesin status (audit 14/12): callback boleh diulang/di-replay siapa pun yang tahu trx_id.
  //  - paid hanya dari belum-bayar (pending_payment/expired/cancelled) DAN belum pernah direfund;
  //  - status gagal/expired/cancel dari iPaymu hanya menimpa pending_payment (tidak menurunkan paid).
  const decision = ipaymuTransition(order, newStatus);
  if (!decision.apply) {
    if (decision.alert) {
      try {
        await notifyAdmin(
          `⚠️ <b>iPaymu: callback ${newStatus} untuk order ${order.status}${order.refunded_at ? " (sudah refund)" : ""}</b>\n\n` +
            `Order: <code>${orderCode}</code>\nTrx id: <code>${trxId}</code>\n\n` +
            `Order TIDAK diubah. Kalau ini pembayaran baru yang asli, cek dashboard iPaymu lalu tangani manual.`,
        );
      } catch (e) {
        console.warn("[ipaymu/notify] notifyAdmin failed:", e?.message || e);
      }
    }
    return respond(res, 200, { ok: true, info: decision.info });
  }

  const updates = {
    status: newStatus,
    midtrans_transaction_id: String(trxId || ""),
    payment_channel: `${trxDetail.paymentMethod}/${trxDetail.paymentChannel}`.toUpperCase(),
    midtrans_raw: payload,
  };
  if (newStatus === "paid") {
    const paidAt = new Date().toISOString();
    updates.paid_at = paidAt;
    const custom = order.custom_data;
    if (order.game_slug === "sky-via-gift" && custom && custom.friend_preselected === true) {
      updates.friend_added_at = paidAt;
      updates.scheduled_send_at = paidAt;
    }
  }

  const { data: updRows, error: updErr } = await supabase
    .from("orders")
    .update(updates)
    .eq("id", order.id)
    .eq("status", order.status)
    .is("refunded_at", null)
    .select("id");
  if (updErr) {
    console.error("[ipaymu/notify] update failed:", updErr);
    return respond(res, 500, { error: "update failed" });
  }
  // Status berubah di tengah jalan (poller/admin/notify paralel) → jangan efek samping dobel.
  if (!updRows || updRows.length === 0) return respond(res, 200, { ok: true, info: "raced" });

  // Bump vouchers.used_count on paid transition (fixes
  // skyrastore/skyra-marketplace#13). Idempotent via the
  // "already fulfilled" short-circuit above; a retry that finds
  // status=paid/fulfilling/done exits before this point.
  // VIP vouchers (vip_mode=true) land on orders with voucher_code
  // but voucher_discount_idr=0 — gate on >0 so VIPs don't bump.
  // Only on a REAL transition into paid. iPaymu can resend the paid
  // callback while the order is still "paid" (manual products wait for
  // admin), and the short-circuit above only covers done/fulfilling.
  // "cancelled" too: an admin cancel doesn't stop the buyer paying the
  // still-open iPaymu link, and that payment revives the order.
  const wasUnpaid = ["pending_payment", "expired", "cancelled"].includes(order.status);
  if (newStatus === "paid" && (order.status === "expired" || order.status === "cancelled")) {
    try { await reclaimVoucherOnRevive(order); } catch (e) { console.warn("[ipaymu/notify] reclaim voucher:", e?.message || e); }
    await reviveServiceQueue(order.id);
  }
  if (newStatus === "paid" && wasUnpaid && order.voucher_code && Number(order.voucher_discount_idr || 0) > 0) {
    const { error: rpcErr } = await supabase.rpc("increment_voucher_usage", {
      p_code: order.voucher_code,
    });
    if (rpcErr) {
      console.error(
        `[ipaymu/notify] increment_voucher_usage failed for ${order.voucher_code} on ${orderCode}:`,
        rpcErr.message,
      );
    }
  }

  // Poller watches the orders table and fires Telegram notifications +
  // supplier fulfillment on status transitions. This webhook's job is
  // just to flip the status; duplicating notify here would double-fire
  // on iPaymu's retry storms.

  return respond(res, 200, { ok: true, orderCode, newStatus });
}

// ─────────────────────────────────────────────
// UniPlay inquiry — lets the product page check a user+server pair
// against UniPlay BEFORE the buyer pays. Returns the nickname where
// UniPlay returns one, plus an inquiryId the order create step
// later carries so fulfilment skips a second resolve round-trip.
//
// Catalog lookup (and its ambiguity rules) lives in uniplay-resolver.js
// so this endpoint stays in sync with fulfilment.
// ─────────────────────────────────────────────
const INQUIRY_CACHE_TTL_MS = 30_000;
const inquiryCatalogCache = { dtu: null, voucher: null, ppob: null, at: 0 };

async function getCatalogForInquiry() {
  if (inquiryCatalogCache.dtu && Date.now() - inquiryCatalogCache.at < INQUIRY_CACHE_TTL_MS) {
    return inquiryCatalogCache;
  }
  // Sequential — see fulfill.js:getUniplayCatalog for the token-race
  // reason. The uniplay.js mutex also covers us, but the explicit
  // order documents intent.
  const dtu = await getDTU().catch(() => []);
  const voucher = await getVoucher().catch(() => []);
  const ppob = await getPPOB().catch(() => []);
  inquiryCatalogCache.dtu = dtu;
  inquiryCatalogCache.voucher = voucher;
  inquiryCatalogCache.ppob = ppob;
  inquiryCatalogCache.at = Date.now();
  return inquiryCatalogCache;
}

async function handleUniplayInquiry(req, res) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr);
  if (!auth.ok) {
    console.warn(`[uniplay/inquiry] rejected: ${auth.reason}`);
    return respond(res, 401, { error: auth.reason });
  }

  let payload;
  try {
    payload = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { error: "invalid JSON body" });
  }

  const supplierSku = String(payload.supplierSku || "");
  const userId = String(payload.userId || "").trim();
  const serverId = String(payload.serverId || "").trim();
  const nameOverride = payload.uniplayNameOverride ? String(payload.uniplayNameOverride) : "";
  // Marketplace sends the current sell price so the VPS can block a pre-pay
  // check when UniPlay's cost has risen above it; UI shouldn't offer Pay
  // on a product we can't fulfil without losing money.
  const sellPrice = Number(payload.sellPriceIdr || 0);

  if (!supplierSku.includes("--")) {
    return respond(res, 400, { error: "supplierSku missing --" });
  }
  if (!userId) {
    return respond(res, 400, { error: "userId required" });
  }

  const { dtu, voucher, ppob } = await getCatalogForInquiry();
  const resolved = resolveUniplayItem({
    supplierSku,
    uniplayNameOverride: nameOverride,
    catalogItems: [...dtu, ...voucher, ...ppob],
  });

  if (!resolved.ok) {
    const status = resolved.ambiguous ? 409 : 404;
    return respond(res, status, {
      error: resolved.error,
      ambiguous: resolved.ambiguous || false,
      attempts: resolved.attempts,
    });
  }

  const { item, denom, matchedVia } = resolved;
  const entitasId = item.id ?? item.entitas_id ?? item.entitasId;
  if (!entitasId || !denom.id) {
    return respond(res, 502, { error: "UniPlay returned missing entitas_id or denom.id" });
  }

  // Price guard before we burn a UniPlay call. If the cost already exceeds
  // the sell price, no point asking UniPlay to verify the user — Pay has
  // to stay blocked either way.
  const denomPrice = Number(denom.price || 0);
  if (sellPrice > 0 && denomPrice > sellPrice) {
    return respond(res, 200, {
      valid: false,
      reason: `Modal UniPlay Rp ${denomPrice.toLocaleString("id-ID")} > harga jual Rp ${sellPrice.toLocaleString("id-ID")}. Hubungi admin.`,
      priceGuard: true,
      matchedVia,
      matchedGame: item.name,
    });
  }

  try {
    const result = await inquiryPayment({ entitasId, denomId: denom.id, userId, serverId });
    const info = result.info || {};
    const nickname =
      info.nickname || info.username || info.user_name || info.account_name || info.customer_name || null;
    return respond(res, 200, {
      valid: true,
      inquiryId: result.inquiryId,
      nickname: nickname ? String(nickname) : null,
      matchedVia,
      matchedGame: item.name,
      price: Number(info.price ?? denomPrice),
    });
  } catch (err) {
    // UniPlay returns the reason in err.message: "INVALID_USER_ID_OR_ADDITIONAL_ID"
    // or similar. Pass it through so the UI can surface a specific message.
    const msg = String(err?.message || err);
    return respond(res, 200, { valid: false, reason: msg, matchedVia, matchedGame: item.name });
  }
}

// ─── /client-error ────────────────────────────────────────────────
//
// Marketplace edge posts JS runtime errors here; we dedupe by error
// signature + cap total forwarded messages per hour, then relay the
// survivors to the admin's Telegram chat so a bad deploy surfaces
// without needing Cloudflare Pages Logs. Non-matching / unauth /
// malformed requests are 204'd (not 400) so the buyer's beacon never
// triggers a retry.

// In-process state — service survives pm2 restart, this resets then,
// which is actually desirable: a flap after a restart is new context.
const CLIENT_ERROR_DEDUP_MS = 5 * 60 * 1000;      // same sig once per 5 min
const CLIENT_ERROR_HOURLY_CAP = 20;               // max messages per rolling hour
const clientErrorSigAt = new Map();               // signature → lastSentMs
const clientErrorTimestamps = [];                 // rolling-hour timestamps

function clientErrorSignature(body) {
  // Group by name + first non-cosmetic chunk of the message, so a
  // ChunkLoadError spike reads as one row no matter which hash was
  // in the URL. Drops hash-looking suffixes to collapse variants.
  const name = String(body.name || "").slice(0, 80);
  const msg = String(body.message || "")
    .replace(/[0-9a-f]{8,}/gi, "#")               // chunk hashes / uuids
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return `${name}|${msg}`;
}

async function handleClientError(req, res) {
  let body = {};
  try {
    const raw = await readBody(req);
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return respond(res, 204, { ok: true });
  }

  // Shared-secret gate. Missing on this side means endpoint is OFF; we
  // 204 silently rather than 500 so beacons on page unload don't retry.
  const sent = String(req.headers["x-client-error-secret"] || "");
  if (!CLIENT_ERROR_SECRET || sent !== CLIENT_ERROR_SECRET) {
    return respond(res, 204, { ok: true });
  }

  const now = Date.now();
  // Hourly cap: evict timestamps older than 1 h, then compare.
  while (clientErrorTimestamps.length && now - clientErrorTimestamps[0] > 60 * 60 * 1000) {
    clientErrorTimestamps.shift();
  }
  if (clientErrorTimestamps.length >= CLIENT_ERROR_HOURLY_CAP) {
    return respond(res, 200, { ok: true, throttled: "hourly" });
  }

  // Dedup same signature within 5 min.
  const sig = clientErrorSignature(body);
  const lastAt = clientErrorSigAt.get(sig);
  if (lastAt && now - lastAt < CLIENT_ERROR_DEDUP_MS) {
    return respond(res, 200, { ok: true, throttled: "dedup" });
  }
  clientErrorSigAt.set(sig, now);
  clientErrorTimestamps.push(now);

  // Format for Telegram. HTML-escape every field — body contents are
  // untrusted (stack traces, URLs, UAs can carry angle brackets).
  const esc = (s) =>
    String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  const kind = esc(body.kind || "unknown");
  const name = esc(body.name || "Error");
  const message = esc(body.message || "(no message)").slice(0, 600);
  const url = esc(body.url || "").slice(0, 200);
  const ua = esc(body.ua || "").slice(0, 160);
  const stackLine = (body.stack || "")
    .split("\n")
    .slice(0, 3)
    .map((l) => esc(l).trim())
    .filter(Boolean)
    .join("\n");

  const text =
    `🚨 <b>Client error</b> <code>${kind}</code>\n` +
    `<b>${name}</b>: ${message}\n` +
    (url ? `📍 <code>${url}</code>\n` : "") +
    (ua ? `🧭 <code>${ua}</code>\n` : "") +
    (stackLine ? `<pre>${stackLine}</pre>` : "");

  notifyAdmin(text, {}, { kind: "client_error", level: "info" }).catch((e) => console.error("[client-error] notifyAdmin failed:", e?.message || e));

  return respond(res, 200, { ok: true });
}

// QRIS GoPay auto-confirm (MacroDroid on the owner's phone → here).
const handleGopayNotify = makeGopayNotifyHandler({
  supabase,
  confirmPaid: (id, extra, actor) => ORDER_ACTIONS.confirm_paid(id, extra, actor),
  notifyAdmin,
  respond,
});

// PayPal auto-confirm (MacroDroid, notif aplikasi PayPal → here). Same confirm
// path as the admin panel (runOrderAction → ORDER_ACTIONS.confirm_paid).
const handlePaypalNotify = makePaypalNotifyHandler({
  store: makePaypalStore(supabase),
  confirmPaid: (id, actor) => runOrderAction("confirm_paid", id, "", actor),
  notifyAdmin,
  respond,
});

async function handleRequest(req, res) {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      return respond(res, 200, { ok: true, service: "skyra-sync-http" });
    }
    // Cermin gambar game: publik, hanya-baca, tanpa HMAC. Validasi nama file ada di handler.
    if (url.pathname.startsWith("/img/")) {
      return handleMirrorRequest(req, res, { respond });
    }
    if (req.method === "POST" && url.pathname === "/ipaymu/create") {
      return handleIpaymuCreate(req, res);
    }
    if (req.method === "POST" && url.pathname === "/ipaymu/notify") {
      return handleIpaymuNotify(req, res);
    }
    if (req.method === "GET" && url.pathname === "/ipaymu/notify") {
      return respond(res, 200, { ok: true, info: "iPaymu webhook endpoint (POST expected)" });
    }
    if (req.method === "POST" && url.pathname === "/uniplay/inquiry") {
      return handleUniplayInquiry(req, res);
    }
    if (req.method === "GET" && url.pathname.startsWith("/wa/")) {
      return handleWaInvoice(res, url);
    }
    if (req.method === "POST" && url.pathname === "/admin/action") {
      return handleAdminAction(req, res, { readBody, respond });
    }
    if (req.method === "POST" && url.pathname === "/worker/action") {
      return handleWorkerAction(req, res, { readBody, respond });
    }
    // Joki (Sky): panel worker Joki & aksi pembeli (HMAC path sendiri; 503 bila JOKI_ENABLED != true).
    if (req.method === "POST" && url.pathname === "/worker/joki/action") {
      return handleJokiWorkerAction(req, res, { readBody, respond });
    }
    if (req.method === "POST" && url.pathname === "/joki/buyer") {
      return handleJokiBuyer(req, res, { readBody, respond });
    }
    if (req.method === "POST" && url.pathname === "/gopay/notify") {
      return handleGopayNotify(req, res);
    }
    if (req.method === "POST" && url.pathname === "/paypal/notify") {
      return handlePaypalNotify(req, res);
    }
    if (req.method === "POST" && url.pathname === "/client-error") {
      return handleClientError(req, res);
    }
    return respond(res, 404, { error: "not found" });
  } catch (err) {
    console.error("[http] unhandled:", err);
    return respond(res, 500, { error: "server error" });
  }
}

export function startHttpServer() {
  const server = http.createServer(handleRequest);
  server.listen(PORT, () => {
    console.log(`[http] listening on :${PORT}`);
  });
  return server;
}
