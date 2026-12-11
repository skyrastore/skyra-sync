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

import { ORDER_ACTIONS } from "./order-actions.js";
import { fetchGifters } from "./sheet-sync.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPLAY_TTL_MS = 10 * 60 * 1000;
const seenRequestIds = new Map(); // Request-Id → first-seen ms

function rememberRequestId(id) {
  const now = Date.now();
  for (const [k, t] of seenRequestIds) {
    if (now - t > REPLAY_TTL_MS) seenRequestIds.delete(k);
  }
  if (seenRequestIds.has(id)) return false;
  seenRequestIds.set(id, now);
  return true;
}

export async function handleAdminAction(req, res, { readBody, verifyBridgeSignature, respond }) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr);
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

  const fn = Object.prototype.hasOwnProperty.call(ORDER_ACTIONS, action) ? ORDER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const id = String(body?.order_id || "");
  if (!UUID_RE.test(id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  const extra = body?.extra == null ? "" : String(body.extra).slice(0, 80);

  try {
    const result = await fn(id, extra, actor);
    const { status = 200, ...rest } = result || {};
    console.log(`[admin/action] ${action} ${id} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[admin/action] ${action} ${id} error:`, e?.message || e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}
