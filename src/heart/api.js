// ═══════════════════════════════════════════════════════════
// HTTP Heart:
//  - /admin/action dengan action "heart_*" → handleHeartAdmin (HMAC sudah
//    diverifikasi di admin-api.js; body.params = objek parameter).
//  - POST /worker/action → HMAC bridge yang sama (Request-Path /worker/action)
//    + replay guard + cek worker aktif per request (role 'worker',
//    heart_workers.status 'active').
// Saat HEART_ENABLED != true semua endpoint Heart menjawab 503.
// ═══════════════════════════════════════════════════════════

import { verifyBridgeSignature, rememberRequestId } from "../admin-api.js";
import { heartEnabled } from "./enabled.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISABLED = { ok: false, message: "Heart belum aktif" };

function cleanParams(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return {};
  const out = {};
  for (const [k, v] of Object.entries(p).slice(0, 40)) {
    if (!/^[a-z_0-9]{1,40}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 300);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (k === "targets" && v && typeof v === "object") {
      out.targets = {};
      for (const t of ["instant", "special", "reguler", "event"]) if (UUID_RE.test(String(v[t] || ""))) out.targets[t] = v[t];
    }
  }
  return out;
}

export async function handleHeartAdmin(action, body, actor, respond, res) {
  if (!heartEnabled()) return respond(res, 503, DISABLED);
  const { HEART_ADMIN_ACTIONS } = await import("./actions.js");
  const fn = Object.prototype.hasOwnProperty.call(HEART_ADMIN_ACTIONS, action) ? HEART_ADMIN_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const params = cleanParams(body?.params);
  if (params.order_id && !UUID_RE.test(params.order_id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  try {
    const { status = 200, ...rest } = (await fn(params, actor)) || {};
    console.log(`[heart/admin] ${action} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[heart/admin] ${action} error:`, e?.message || e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}

const WORKER_PATH = "/worker/action";

export async function handleWorkerAction(req, res, { readBody, respond }) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr, WORKER_PATH);
  if (!auth.ok) {
    console.warn(`[worker/action] rejected: ${auth.reason}`);
    return respond(res, 401, { ok: false, message: "unauthorized" });
  }
  if (!rememberRequestId(String(req.headers["request-id"] || ""))) return respond(res, 401, { ok: false, message: "unauthorized" });
  if (!heartEnabled()) return respond(res, 503, DISABLED);
  let body;
  try {
    body = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { ok: false, message: "invalid JSON" });
  }
  const userId = String(body?.actor?.user_id || "");
  if (!UUID_RE.test(userId)) return respond(res, 401, { ok: false, message: "unauthorized" });
  const action = String(body?.action || "");
  const { HEART_WORKER_ACTIONS, resolveWorker } = await import("./actions.js");
  const fn = Object.prototype.hasOwnProperty.call(HEART_WORKER_ACTIONS, action) ? HEART_WORKER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const params = cleanParams(body?.params);
  if (params.order_id && !UUID_RE.test(params.order_id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  try {
    const { worker, error } = await resolveWorker(userId); // cek ulang tiap request (addendum #4)
    if (error) {
      const { status, ...rest } = error;
      return respond(res, status, rest);
    }
    const actor = { user_id: userId, label: `worker:${worker.name}` };
    const { status = 200, ...rest } = (await fn(worker, params, actor)) || {};
    console.log(`[worker/action] ${action} by ${worker.name} → ${status} ${rest.message || ""}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[worker/action] ${action} error:`, e?.message || e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}
