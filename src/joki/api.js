// ═══════════════════════════════════════════════════════════
// HTTP Joki (Sky) — pola src/heart/api.js:
//  - /admin/action dengan action "jsky_*" → handleJokiAdmin (HMAC sudah dicek di admin-api.js).
//  - POST /worker/joki/action → HMAC bridge (Request-Path /worker/joki/action) + replay guard
//    + cek worker Joki aktif per request (role 'worker', jsky_workers.status 'active').
//  - POST /joki/buyer → HMAC bridge (Request-Path /joki/buyer). Route web pembeli SUDAH
//    memverifikasi pemilik (akun / kontak) dan mengirim params.verified; VPS menegakkan
//    guard status/kepemilikan order.
// JOKI_ENABLED != true → 503. JOKI_SHADOW=true → aksi tulis ditolak 403.
//
// KONTRAK KEAMANAN (sama dengan Heart): body.actor.user_id HANYA dari sesi Supabase yang
// sudah diverifikasi server marketplace; field params tak dikenal dibuang (cleanParams);
// respons reveal_credentials TIDAK PERNAH di-log (hanya nama aksi + status).
// ═══════════════════════════════════════════════════════════

import { verifyBridgeSignature, rememberRequestId } from "../admin-api.js";
import { onBehalfActor } from "../act-as.js";
import { jokiEnabled, jokiShadow, SHADOW_REFUSE_MSG } from "./enabled.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISABLED = { ok: false, message: "Joki belum aktif" };
// Pesan ke pembeli (/joki/buyer) wajib bahasa Inggris (storefront English-only).
const BUYER_DISABLED = { ok: false, message: "This service isn't available right now. Please try again later." };
const BUYER_SHADOW_MSG = "This action isn't available yet. Please contact admin on WhatsApp.";
export const WORKER_PATH = "/worker/joki/action";
export const BUYER_PATH = "/joki/buyer";

// Aksi admin yang tetap boleh di mode bayangan (sinkron dengan actions.JOKI_SHADOW_ADMIN_ALLOWED).
export const SHADOW_ADMIN_ALLOWED = new Set(["jsky_payroll", "jsky_payroll_detail", "jsky_order_detail", "jsky_finance_list", "jsky_resign_preview", "jsky_shadow_sync", "jsky_shadow_status", "jsky_whitelist_set"]);
export function shadowRefusesAdmin(action, shadow = jokiShadow()) {
  return shadow && !SHADOW_ADMIN_ALLOWED.has(action);
}
export function shadowRefusesWorker(action, readSet, shadow = jokiShadow()) {
  return shadow && !readSet.has(action);
}
// Pembeli: hanya lihat di mode bayangan (pembeli tetap di sistem lama).
export const BUYER_READ_ACTIONS = new Set(["buyer_view"]);

const STR_LONG = new Set(["gifts", "path", "signed_url"]);
export function cleanParams(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return {};
  const out = {};
  for (const [k, v] of Object.entries(p).slice(0, 40)) {
    if (!/^[a-z_0-9]{1,40}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, STR_LONG.has(k) ? 2000 : 500);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (k === "gifts" && Array.isArray(v)) out.gifts = v.slice(0, 10).map((g) => ({ name: String(g?.name || "").slice(0, 100), qty: Number(g?.qty) || 0 }));
  }
  return out;
}

async function A() {
  return import("./actions.js");
}

export async function handleJokiAdmin(action, body, actor, respond, res) {
  if (!jokiEnabled()) return respond(res, 503, DISABLED);
  const { JOKI_ADMIN_ACTIONS, logJokiError } = await A();
  const fn = Object.prototype.hasOwnProperty.call(JOKI_ADMIN_ACTIONS, action) ? JOKI_ADMIN_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  if (shadowRefusesAdmin(action)) return respond(res, 403, { ok: false, message: SHADOW_REFUSE_MSG, shadow: true });
  const params = cleanParams(body?.params);
  for (const k of ["order_id", "worker_id", "product_id", "target_cr", "target_other", "target_inrush"]) {
    if (params[k] != null && params[k] !== "" && !UUID_RE.test(String(params[k]))) return respond(res, 400, { ok: false, message: `${k} tidak valid` });
  }
  try {
    const { status = 200, ...rest } = (await fn(params, actor)) || {};
    console.log(`[joki/admin] ${action} by ${actor.label || "?"} → ${status}${action === "jsky_reveal_credentials" ? "" : ` ${rest.message || ""}`}`);
    if (status >= 500) await logJokiError("admin", action, params.order_id, rest.message || `status ${status}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[joki/admin] ${action} error:`, e?.message || e);
    await logJokiError("admin", action, params.order_id, e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}

// Validasi body /worker/joki/action (sama dengan Heart checkWorkerBody).
export function checkWorkerBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, message: "body tidak valid" };
  if (typeof body.action !== "string" || !/^[a-z_]{1,40}$/.test(body.action)) return { ok: false, status: 400, message: "action tidak valid" };
  if (body.params != null && (typeof body.params !== "object" || Array.isArray(body.params))) return { ok: false, status: 400, message: "params tidak valid" };
  const a = body.actor;
  if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, status: 401, message: "unauthorized" };
  if (typeof a.user_id !== "string" || !UUID_RE.test(a.user_id)) return { ok: false, status: 401, message: "unauthorized" };
  if (a.view_as_worker_id != null) {
    if (typeof a.view_as_worker_id !== "string" || !UUID_RE.test(a.view_as_worker_id)) return { ok: false, status: 400, message: "view_as tidak valid" };
    return { ok: true, userId: a.user_id.toLowerCase(), viewAsWorkerId: a.view_as_worker_id.toLowerCase() };
  }
  return { ok: true, userId: a.user_id.toLowerCase() };
}

export async function handleJokiWorkerAction(req, res, { readBody, respond }) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr, WORKER_PATH);
  if (!auth.ok) {
    console.warn(`[joki/worker] rejected: ${auth.reason}`);
    return respond(res, 401, { ok: false, message: "unauthorized" });
  }
  if (!rememberRequestId(String(req.headers["request-id"] || ""))) return respond(res, 401, { ok: false, message: "unauthorized" });
  if (!jokiEnabled()) return respond(res, 503, DISABLED);
  let body;
  try {
    body = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { ok: false, message: "invalid JSON" });
  }
  const shape = checkWorkerBody(body);
  if (!shape.ok) return respond(res, shape.status, { ok: false, message: shape.message });
  const action = String(body.action);
  const { JOKI_WORKER_ACTIONS, JOKI_WORKER_READ_ACTIONS, JOKI_ADMIN_AS_BLOCKED, JOKI_ADMIN_AS_REVEAL_MSG, resolveWorker, resolveViewAsWorker, logJokiError } = await A();
  const fn = Object.prototype.hasOwnProperty.call(JOKI_WORKER_ACTIONS, action) ? JOKI_WORKER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const params = cleanParams(body.params);
  if (params.order_id && !UUID_RE.test(params.order_id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  // Mode bayangan: aksi tulis ditolak untuk SEMUA (worker maupun admin atas nama worker).
  if (shadowRefusesWorker(action, JOKI_WORKER_READ_ACTIONS)) return respond(res, 403, { ok: false, message: SHADOW_REFUSE_MSG, shadow: true });
  // Mode admin (view_as_worker_id + aksi tulis): administrator menjalankan aksi atas nama worker.
  // Kredensial pembeli TIDAK pernah dibuka lewat jalur ini (admin punya alur sendiri yang diaudit).
  const viewAs = shape.viewAsWorkerId || null;
  const isRead = JOKI_WORKER_READ_ACTIONS.has(action);
  if (viewAs && !isRead && JOKI_ADMIN_AS_BLOCKED.has(action)) return respond(res, 403, { ok: false, message: JOKI_ADMIN_AS_REVEAL_MSG });
  try {
    const { worker, error } = viewAs ? await resolveViewAsWorker(shape.userId, viewAs, { write: !isRead }) : await resolveWorker(shape.userId, { readOnly: isRead });
    if (error) {
      const { status, ...rest } = error;
      return respond(res, status, rest);
    }
    const actor = !viewAs
      ? { user_id: shape.userId, label: `worker:${worker.name}` }
      : isRead
        ? { user_id: shape.userId, label: `admin-view:${worker.name}` }
        : onBehalfActor(shape.userId, body.actor?.label, worker);
    const { status = 200, ...rest } = (await fn(worker, params, actor)) || {};
    // Panel membaca admin_act untuk tahu VPS ini mendukung mode admin (VPS lama: tidak ada → tetap mode lihat).
    if (viewAs && action === "me" && rest.data && typeof rest.data === "object") rest.data.admin_act = worker.status === "active";
    if (!isRead || status >= 400) console.log(`[joki/worker] ${action} by ${viewAs ? actor.label : worker.name} → ${status}${action === "reveal_credentials" ? "" : ` ${rest.message || ""}`}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[joki/worker] ${action} error:`, e?.message || e);
    await logJokiError("worker", action, params.order_id, e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}

export async function handleJokiBuyer(req, res, { readBody, respond }) {
  const bodyStr = await readBody(req);
  const auth = verifyBridgeSignature(req, bodyStr, BUYER_PATH);
  if (!auth.ok) return respond(res, 401, { ok: false, message: "unauthorized" });
  if (!rememberRequestId(String(req.headers["request-id"] || ""))) return respond(res, 401, { ok: false, message: "unauthorized" });
  if (!jokiEnabled()) return respond(res, 503, BUYER_DISABLED);
  let body;
  try {
    body = JSON.parse(bodyStr);
  } catch {
    return respond(res, 400, { ok: false, message: "Invalid request." });
  }
  const action = String(body?.action || "");
  const { JOKI_BUYER_ACTIONS, logJokiError } = await A();
  const fn = Object.prototype.hasOwnProperty.call(JOKI_BUYER_ACTIONS, action) ? JOKI_BUYER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "Invalid request." });
  if (jokiShadow() && !BUYER_READ_ACTIONS.has(action)) return respond(res, 403, { ok: false, message: BUYER_SHADOW_MSG, shadow: true });
  const params = cleanParams(body?.params);
  if (!UUID_RE.test(String(params.order_id || ""))) return respond(res, 400, { ok: false, message: "Invalid order." });
  params.verified = body?.params?.verified === true;
  const actor = { user_id: UUID_RE.test(String(body?.actor?.user_id || "")) ? body.actor.user_id : null, label: "buyer" };
  try {
    const { status = 200, ...rest } = (await fn(params, actor)) || {};
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[joki/buyer] ${action} error:`, e?.message || e);
    await logJokiError("buyer", action, params.order_id, e);
    return respond(res, 500, { ok: false, message: "Something went wrong on our side. Please try again in a moment." });
  }
}
