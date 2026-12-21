// ═══════════════════════════════════════════════════════════
// POST /admin/action — admin panel (skyra.id/admin) → VPS.
//
// Called only by the marketplace's /api/admin/* edge routes, which have
// already checked the caller's Supabase session + user_roles
// 'administrator'. Here we trust nothing but the bridge HMAC (same scheme
// and secret as /ipaymu/create) plus a Request-Id replay guard.
//
// Body: { action, order_id, extra?, actor: { user_id, label } }
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import { ORDER_ACTIONS, legacyGuard } from "./order-actions.js";
import { handleManual } from "./manual-order.js";
import { fetchGifters } from "./sheet-sync.js";
import { handleHeartAdmin } from "./heart/api.js";
import { handleJokiAdmin } from "./joki/api.js";
import { sendTestPush } from "./admin-push.js";
import { handleOps } from "./admin-ops.js";
import { handleManualProducts } from "./manual-products.js";
import { revealLoginCred } from "./login-cred-reveal.js";
import { supabase } from "./supabase.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPLAY_TTL_MS = 10 * 60 * 1000;
const seenRequestIds = new Map(); // Request-Id → first-seen ms

export function rememberRequestId(id) {
  const now = Date.now();
  for (const [k, t] of seenRequestIds) {
    if (now - t > REPLAY_TTL_MS) seenRequestIds.delete(k);
  }
  if (seenRequestIds.has(id)) return false;
  seenRequestIds.set(id, now);
  return true;
}

// Same HMAC scheme as the payment bridge, plus the request path in the
// signed string so a signature made for another endpoint can't be
// replayed here (web: lib/gateway-bridge.ts signBridgeHeaders(path)).
const ADMIN_PATH = "/admin/action";
const MAX_SKEW_MS = 5 * 60 * 1000;

export function verifyBridgeSignature(req, bodyStr, path = ADMIN_PATH) {
  const secret = process.env.GATEWAY_BRIDGE_SECRET || "";
  if (!secret) return { ok: false, reason: "bridge secret not set" };
  const sig = String(req.headers["signature"] || "");
  const reqId = String(req.headers["request-id"] || "");
  const ts = String(req.headers["request-timestamp"] || "");
  if (!sig || !reqId || !ts) return { ok: false, reason: "missing signature headers" };
  const tsMs = Date.parse(ts);
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > MAX_SKEW_MS) return { ok: false, reason: "stale request timestamp" };
  const digest = crypto.createHash("sha256").update(bodyStr, "utf8").digest("base64");
  const raw = [`Request-Id:${reqId}`, `Request-Timestamp:${ts}`, `Digest:${digest}`, `Request-Path:${path}`].join("\n");
  const expected = `HMACSHA256=${crypto.createHmac("sha256", secret).update(raw, "utf8").digest("base64")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: "signature mismatch" };
}

export async function handleAdminAction(req, res, { readBody, respond }) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr, ADMIN_PATH);
  if (!auth.ok) {
    console.warn(`[admin/action] rejected: ${auth.reason}`);
    return respond(res, 401, { ok: false, message: "unauthorized" });
  }
  const reqId = String(req.headers["request-id"] || "");
  if (!rememberRequestId(reqId)) {
    console.warn(`[admin/action] replayed Request-Id ${reqId}`);
    return respond(res, 401, { ok: false, message: "unauthorized" });
  }

  let body;
  try {
    body = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { ok: false, message: "invalid JSON" });
  }
  const action = String(body?.action || "");
  const actor = {
    user_id: UUID_RE.test(String(body?.actor?.user_id || "")) ? body.actor.user_id : null,
    label: String(body?.actor?.label || "").slice(0, 120) || null,
  };

  // Heart (Sky): action heart_* → modul src/heart (503 bila HEART_ENABLED != true).
  if (action.startsWith("heart_")) return handleHeartAdmin(action, body, actor, respond, res);
  // Joki (Sky): action jsky_* → modul src/joki (503 bila JOKI_ENABLED != true).
  if (action.startsWith("jsky_")) return handleJokiAdmin(action, body, actor, respond, res);

  // Pengganti perintah Telegram non-order (src/admin-ops.js). PIN untuk
  // ops_wallet_adjust sudah dicek di web sebelum bridge dipanggil.
  if (action.startsWith("ops_")) {
    try {
      const r = await handleOps(action, body?.params, actor);
      const { status = 200, ...rest } = r || {};
      console.log(`[admin/action] ${action} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
      return respond(res, status, rest);
    } catch (e) {
      console.error(`[admin/action] ${action} error:`, e?.message || e);
      return respond(res, 500, { ok: false, message: "server error" });
    }
  }

  // Produk manual (panel): manual_product_list / _save / _status + manual_stock_add → Apps Script LPH.
  if (action.startsWith("manual_product_") || action === "manual_stock_add") {
    try {
      const r = await handleManualProducts(action, body?.params, actor);
      const { status = 200, ...rest } = r || {};
      console.log(`[admin/action] ${action} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
      return respond(res, status, rest);
    } catch (e) {
      console.error(`[admin/action] ${action} error:`, e?.message || e);
      return respond(res, 500, { ok: false, message: "server error" });
    }
  }

  // Order manual (panel): manual_catalog / manual_create / manual_resync / manual_import.
  if (action.startsWith("manual_")) {
    try {
      const r = await handleManual(action, body?.params, actor);
      const { status = 200, ...rest } = r || {};
      console.log(`[admin/action] ${action} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
      return respond(res, status, rest);
    } catch (e) {
      console.error(`[admin/action] ${action} error:`, e?.message || e);
      return respond(res, 500, { ok: false, message: "server error" });
    }
  }

  // Read-only helper: gifter names + remaining $ for the pick/change UI.
  if (action === "list_gifters") {
    try {
      const r = await fetchGifters();
      const gifters = (r?.gifters || []).map((g) => ({ name: g.name, sisa_usd: Number(g.sisa_usd) || 0 }));
      return respond(res, 200, { ok: true, message: "ok", data: { gifters } });
    } catch (e) {
      return respond(res, 502, { ok: false, message: "Gagal ambil daftar gifter" });
    }
  }

  // Notif HP: kirim notif tes ke semua HP admin yang sudah langganan.
  if (action === "push_test") {
    try {
      const r = await sendTestPush();
      if (r.skipped === "no-vapid") return respond(res, 503, { ok: false, message: "Kunci VAPID belum diisi di VPS" });
      return respond(res, 200, { ok: true, message: r.sent ? `Notif tes terkirim ke ${r.sent} perangkat` : "Belum ada perangkat yang aktif", data: r });
    } catch (e) {
      console.warn("[admin/action] push_test error:", e?.message || e);
      return respond(res, 502, { ok: false, message: "Gagal kirim notif tes" });
    }
  }

  // "Lihat password/kode" order login: dekripsi di VPS (src/login-cred-reveal.js).
  // Respons berisi password → log hanya nama aksi + status, tanpa isi / message.
  if (action === "login_cred_reveal") {
    const id = String(body?.order_id || "");
    if (!UUID_RE.test(id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
    try {
      const { status = 200, ...rest } = (await revealLoginCred(id, actor, { db: supabase })) || {};
      console.log(`[admin/action] login_cred_reveal ${id} by ${actor.label || "?"} → ${status}`);
      return respond(res, status, rest);
    } catch (e) {
      console.error(`[admin/action] login_cred_reveal ${id} error:`, e?.message || e);
      return respond(res, 500, { ok: false, message: "server error" });
    }
  }

  const fn = Object.prototype.hasOwnProperty.call(ORDER_ACTIONS, action) ? ORDER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const id = String(body?.order_id || "");
  if (!UUID_RE.test(id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  const extra = body?.extra == null ? "" : String(body.extra).slice(0, 80);

  try {
    const legacy = await legacyGuard(action, id);
    if (legacy) {
      const { status = 409, ...rest } = legacy;
      return respond(res, status, rest);
    }
    // expect = nilai lama yang dilihat admin (guard lost update antar admin, mis. change_gifter).
    const expect = body?.expect == null ? null : String(body.expect).slice(0, 80);
    const result = await fn(id, extra, actor, { expect });
    const { status = 200, ...rest } = result || {};
    console.log(`[admin/action] ${action} ${id} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[admin/action] ${action} ${id} error:`, e?.message || e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}
