// ═══════════════════════════════════════════════════════════
// iPaymu API v2 client — runs on VPS (IP-whitelisted at iPaymu).
//
// Docs: https://docs.ipaymu.com/
//
// Signature (v2):
//   bodyHash  = sha256(request_body_string).hex().toLowerCase()
//   stringToSign = `${METHOD}:${va}:${bodyHash}:${apiKey}`
//   signature = hmac_sha256(stringToSign, apiKey).hex().toLowerCase()
//
// Headers on every call:
//   va           — merchant VA (from iPaymu dashboard)
//   signature    — as above
//   timestamp    — yyyymmddHHmmss (local server time)
//   accept       — application/json
//   content-type — application/json
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";

const IPAYMU_ENV = (process.env.IPAYMU_ENV || "sandbox").toLowerCase();
const IS_PROD = IPAYMU_ENV === "production";

export const IPAYMU_API_BASE = IS_PROD
  ? "https://my.ipaymu.com"
  : "https://sandbox.ipaymu.com";

const CREATE_PATH = "/api/v2/payment";
const TRANSACTION_PATH = "/api/v2/transaction";

function sha256HexLower(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex").toLowerCase();
}

function hmacSha256HexLower(key, input) {
  return crypto.createHmac("sha256", key).update(input, "utf8").digest("hex").toLowerCase();
}

function stamp() {
  // yyyymmddHHmmss in merchant local time, per iPaymu examples.
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getFullYear().toString() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

function headers(method, bodyStr) {
  const va = process.env.IPAYMU_VA;
  const apiKey = process.env.IPAYMU_API_KEY;
  if (!va || !apiKey) {
    throw new Error("IPAYMU_VA or IPAYMU_API_KEY not set on VPS env");
  }
  const bodyHash = sha256HexLower(bodyStr || "{}");
  const stringToSign = `${method}:${va}:${bodyHash}:${apiKey}`;
  const signature = hmacSha256HexLower(apiKey, stringToSign);
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    va,
    signature,
    timestamp: stamp(),
  };
}

// ─────────────────────────────────────────────
// Create payment — returns hosted URL + sessionId
// ─────────────────────────────────────────────
export async function createPayment(input) {
  // input: { orderCode, grossAmount, itemName, customerName, customerEmail,
  //          customerPhone, paymentMethod, paymentChannel, returnUrl, notifyUrl }
  const amount = Math.round(Number(input.grossAmount));
  const body = {
    product: [String(input.itemName || input.orderCode).slice(0, 100)],
    qty: [1],
    price: [amount],
    referenceId: input.orderCode,
    returnUrl: input.returnUrl,
    notifyUrl: input.notifyUrl,
    buyerName: input.customerName || "Skyra Buyer",
    buyerEmail: input.customerEmail || "noreply@skyra.id",
    buyerPhone: input.customerPhone || "6281234567890",
    paymentMethod: input.paymentMethod,
    paymentChannel: input.paymentChannel,
    expired: 60,
    expiredType: "minutes",
  };

  const bodyStr = JSON.stringify(body);
  const url = `${IPAYMU_API_BASE}${CREATE_PATH}`;

  const res = await fetch(url, {
    method: "POST",
    headers: headers("POST", bodyStr),
    body: bodyStr,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.Status !== 200) {
    const msg = data.Message || JSON.stringify(data);
    throw new Error(`iPaymu create payment failed: ${msg}`);
  }

  // Response shape: { Status, Message, Data: { SessionID, Url } }
  const payload = data.Data || {};
  const paymentUrl = payload.Url || payload.url || "";
  const sessionId = payload.SessionID || payload.sessionId || "";
  if (!paymentUrl) {
    throw new Error(`iPaymu create payment: missing Url in response`);
  }
  return { paymentUrl, sessionId };
}

// ─────────────────────────────────────────────
// Verify a notification by re-fetching the transaction from iPaymu.
// The classic iPaymu webhook is not cryptographically signed — the
// documented defensive pattern is to call back with the trx id and
// confirm status from iPaymu's own records before fulfilling.
// Returns { statusDesc, statusCode, amount, paymentMethod, paymentChannel,
// referenceId } or null when the id does not exist on iPaymu's side.
//
// Keep StatusDesc and Status separate: text descriptions vary by locale
// and by whether the transaction is settled yet (e.g. "sukses belum
// settle" when realtime settlement is off), so the numeric Status code
// is the authoritative signal. The caller matches on both.
// ─────────────────────────────────────────────
export async function fetchTransaction(trxId) {
  const body = { transactionId: String(trxId) };
  const bodyStr = JSON.stringify(body);
  const url = `${IPAYMU_API_BASE}${TRANSACTION_PATH}`;

  const res = await fetch(url, {
    method: "POST",
    headers: headers("POST", bodyStr),
    body: bodyStr,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.Status !== 200 || !data.Data) {
    return null;
  }
  const d = data.Data;
  // Status is a numeric code in the transaction detail payload; coerce
  // defensively because iPaymu occasionally sends it as a string.
  const rawCode = d.Status;
  const statusCode = rawCode == null || rawCode === "" ? null : Number(rawCode);
  return {
    statusDesc: String(d.StatusDesc || "").toLowerCase(),
    statusCode: Number.isFinite(statusCode) ? statusCode : null,
    amount: Number(d.Amount || 0),
    paymentMethod: String(d.PaymentMethod || "").toLowerCase(),
    paymentChannel: String(d.PaymentChannel || "").toLowerCase(),
    referenceId: d.ReferenceId || d.reference_id || "",
  };
}

// ─────────────────────────────────────────────
// Map iPaymu transaction detail → Skyra order.status
//
// Both the numeric Status code and the StatusDesc text are inspected;
// code wins because the description varies by locale and by settlement
// state. Code reference (per iPaymu docs):
//   1  success, settled
//   6  success, not yet settled  ← what realtime-settlement-off emits
//   0  pending (menunggu pembayaran)
//   2  cancelled (dibatalkan)
//   3  refunded
//   4  error
//   5  failed (gagal)
//  -2  expired (kadaluarsa)
//
// Returns null on an unknown value so the caller can log the raw
// desc+code pair and page the owner instead of silently dropping.
// ─────────────────────────────────────────────
export function mapIpaymuStatus(input) {
  const { statusDesc, statusCode } = normalizeStatusInput(input);
  if (statusCode === 1 || statusCode === 6) return "paid";
  if (statusCode === 0) return "pending_payment";
  if (statusCode === 2) return "cancelled";
  if (statusCode === 3) return "refunded";
  if (statusCode === 4 || statusCode === 5) return "failed";
  if (statusCode === -2) return "expired";
  // Text fallback for payloads where Status was omitted but StatusDesc
  // is present. "berhasil" has historically covered both settled and
  // unsettled variants on the dashboard.
  if (statusDesc.includes("berhasil") || statusDesc.includes("success") || statusDesc === "paid") return "paid";
  if (statusDesc.includes("pending") || statusDesc.includes("menunggu")) return "pending_payment";
  if (statusDesc.includes("kadaluarsa") || statusDesc.includes("expired")) return "expired";
  if (statusDesc.includes("dibatalkan") || statusDesc.includes("cancel")) return "cancelled";
  if (statusDesc.includes("refund")) return "refunded";
  if (statusDesc.includes("gagal") || statusDesc.includes("failed") || statusDesc.includes("error")) return "failed";
  return null;
}

function normalizeStatusInput(input) {
  if (input && typeof input === "object") {
    const desc = String(input.statusDesc || "").toLowerCase();
    const raw = input.statusCode;
    const code = raw == null || raw === "" ? null : Number(raw);
    return { statusDesc: desc, statusCode: Number.isFinite(code) ? code : null };
  }
  // Legacy single-string signature (keeps callers that only have the
  // description working — they just lose the code-based match).
  return { statusDesc: String(input || "").toLowerCase(), statusCode: null };
}
