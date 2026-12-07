// ═══════════════════════════════════════════════════════════
// UniPlay Reseller API Client
// Docs: https://documenter.getpostman.com/view/2760553/TzsbKnVP
//
// UniPlay only honors ONE live access token per merchant at a time:
// calling /access-token again invalidates the token any in-flight
// requests were about to use. Two parallel public-endpoint calls
// (e.g. Promise.all([getDTU(), getVoucher(), getPPOB()])) each
// acquire their own token and the second overlaps the first, so
// at least one call fails with [2000] Invalid Access Token.
//
// Two mechanisms keep this safe for every caller in the worker:
//   1. Mutex: all UniPlay traffic is serialized through a single
//      promise chain. Two call sites can still invoke us in
//      parallel; the lock chains them so UniPlay sees one at a
//      time.
//   2. Cached token: /access-token is called at most once per
//      TOKEN_TTL_MS. The cache is shared process-wide, so the
//      token the inquiry handler gets is the same token the
//      fulfilment path sees.
//   3. Retry on [2000]: if UniPlay rejects a request as Invalid
//      Access Token anyway (e.g. token aged out mid-ttl), the
//      cache is invalidated and the request is retried once with
//      a fresh token.
// ═══════════════════════════════════════════════════════════

import crypto from "crypto";

const BASE_URL = "https://api-reseller.uniplay.id/v1";
// Conservative — if UniPlay rejects a request as [2000], the retry
// path refetches regardless of this ceiling.
const TOKEN_TTL_MS = 25 * 60 * 1000;

// ─────────────────────────────────────────────
// Signature: HMAC-SHA512 with custom key format
// Format: api_key + '|' + json_string
// ─────────────────────────────────────────────
function generateSignature(apiKey, timestamp, extraBody = {}) {
  const body = { api_key: apiKey, timestamp, ...extraBody };
  const jsonString = JSON.stringify(body);
  const hmacKey = `${apiKey}|${jsonString}`;
  return crypto.createHmac("sha512", hmacKey).update(jsonString).digest("hex");
}

// ─────────────────────────────────────────────
// Timestamp format: YYYY-MM-DD HH:mm:ss (UTC+7)
// ─────────────────────────────────────────────
function getTimestamp() {
  const d = new Date(Date.now() + 7 * 3600 * 1000); // WIB
  return d.toISOString().replace("T", " ").split(".")[0];
}

// Per-request timeout. With the mutex in place, a single hung
// UniPlay call would freeze the whole queue — fulfilment, inquiry,
// polling, reconcile — forever. 20s is enough for UniPlay's p99
// but low enough that a dropped connection doesn't stall the worker
// until someone notices.
const REQUEST_TIMEOUT_MS = 20_000;

// ─────────────────────────────────────────────
// Raw request helper — DOES NOT acquire the mutex. Only callers
// already inside the lock may use it.
// ─────────────────────────────────────────────
async function uplRequestRaw(endpoint, body, accessToken = null) {
  const headers = {
    "Content-Type": "application/json",
    "UPL-SIGNATURE": generateSignature(body.api_key, body.timestamp, _omit(body, ["api_key", "timestamp"])),
  };
  if (accessToken) headers["UPL-ACCESS-TOKEN"] = accessToken;

  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await res.json();
  if (data.status !== "200") {
    throw new Error(`UniPlay ${endpoint} failed [${data.status}]: ${data.message}`);
  }
  return data;
}

function _omit(obj, keys) {
  const out = { ...obj };
  keys.forEach((k) => delete out[k]);
  return out;
}

// ═══════════════════════════════════════════════════════════
// Mutex + token cache
// ═══════════════════════════════════════════════════════════

const apiKey = process.env.UNIPLAY_API_KEY;
if (!apiKey) throw new Error("UNIPLAY_API_KEY env var not set");

let cachedToken = null;
let cachedTokenAt = 0;

// Promise-chain lock. Every uplCall appends to `chain`, so the
// next awaiter can't start until the previous one settles. `catch`
// on the tail prevents a rejected call from poisoning the queue.
let chain = Promise.resolve();
function withLock(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}

function isInvalidTokenError(err) {
  const msg = String(err?.message || "");
  return /\[2000\]/.test(msg) && /invalid access token/i.test(msg);
}

function isTimeoutError(err) {
  // AbortSignal.timeout() rejects fetch with DOMException. Depending
  // on the Node version the name is TimeoutError (spec) or
  // AbortError (older) — treat both as timeouts.
  return err?.name === "TimeoutError" || err?.name === "AbortError";
}

// Inside-lock token acquire. Caller MUST be running under withLock.
async function ensureToken(forceRefresh = false) {
  if (!forceRefresh && cachedToken && Date.now() - cachedTokenAt < TOKEN_TTL_MS) {
    return cachedToken;
  }
  const timestamp = getTimestamp();
  const body = { api_key: apiKey, timestamp };
  const data = await uplRequestRaw("/access-token", body);
  cachedToken = data.access_token;
  cachedTokenAt = Date.now();
  return cachedToken;
}

// Wrap a token-using UniPlay call. `buildBody()` returns a fresh
// body dict (with a fresh timestamp) so the retry path doesn't
// resend a stale request.
//
// Retry predicates, both one-shot:
//   - Invalid Access Token ([2000]): token UniPlay saw is dead.
//     Invalidate the cache, fetch a new one, retry with a fresh
//     body (fresh timestamp + signature).
//   - Timeout (AbortSignal fired): the request never came back.
//     Retry once UNLESS this is /confirm-payment — a confirm may
//     have reached UniPlay and already deducted the point balance
//     before the client aborted; retrying would double-charge.
//     Everything else (catalog reads, inquiry, saldo, check-order)
//     is idempotent and safe to retry.
async function uplCall(endpoint, buildBody) {
  return withLock(async () => {
    let token = await ensureToken();
    try {
      return await uplRequestRaw(endpoint, buildBody(), token);
    } catch (err) {
      const isTokenErr = isInvalidTokenError(err);
      const isTimeout = isTimeoutError(err);
      const canRetryTimeout = isTimeout && endpoint !== "/confirm-payment";
      if (!isTokenErr && !canRetryTimeout) throw err;
      if (isTokenErr) {
        cachedToken = null;
        token = await ensureToken(true);
      }
      return await uplRequestRaw(endpoint, buildBody(), token);
    }
  });
}

// ═══════════════════════════════════════════════════════════
// Public API — each goes through uplCall so the mutex + retry
// logic is uniform. Callers may still invoke these in any order
// or in parallel; the lock chains them for UniPlay.
// ═══════════════════════════════════════════════════════════

// Public getAccessToken — some call sites fetch it to pass along
// out of band (there aren't any currently, but keep the export
// shape stable). Returns the SHARED cached token so parallel
// callers don't invalidate one another.
export async function getAccessToken() {
  return withLock(() => ensureToken());
}

export async function getSaldo() {
  const data = await uplCall("/inquiry-saldo", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
  }));
  return Number(data.saldo);
}

export async function getDTU() {
  const data = await uplCall("/inquiry-dtu", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
  }));
  return data.list_dtu || [];
}

export async function getVoucher() {
  const data = await uplCall("/inquiry-voucher", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
  }));
  return data.list_voucher || [];
}

export async function getPPOB() {
  const data = await uplCall("/inquiry-ppob", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
  }));
  // UniPlay support (26 Nov 2026) clarified: PPOB payload uses `listppob`
  // (or `list_ppob`), NOT `list_dtu` as we previously assumed. The old
  // fallback is kept last so any older snapshots still work.
  return data.listppob || data.list_ppob || data.list_dtu || [];
}

export async function inquiryPayment({ entitasId, denomId, userId = "", serverId = "" }) {
  const data = await uplCall("/inquiry-payment", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
    entitas_id: entitasId,
    denom_id: denomId,
    user_id: userId,
    server_id: serverId,
  }));
  return { inquiryId: data.inquiry_id, info: data.inquiry_info };
}

export async function confirmPayment({ inquiryId, pincode }) {
  const data = await uplCall("/confirm-payment", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
    inquiry_id: inquiryId,
    pincode,
  }));
  return { orderId: data.order_id, info: data.order_info };
}

export async function checkOrder(orderId) {
  const data = await uplCall("/check-order", () => ({
    api_key: apiKey,
    timestamp: getTimestamp(),
    order_id: orderId,
  }));
  return { orderId: data.order_id, info: data.order_info };
}
