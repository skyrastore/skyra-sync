// ═══════════════════════════════════════════════════════════
// HTTP Heart:
//  - /admin/action dengan action "heart_*" → handleHeartAdmin (HMAC sudah
//    diverifikasi di admin-api.js; body.params = objek parameter).
//  - POST /worker/action → HMAC bridge yang sama (Request-Path /worker/action)
//    + replay guard + cek worker aktif per request (role 'worker',
//    heart_workers.status 'active').
// Saat HEART_ENABLED != true semua endpoint Heart menjawab 503.
//
// KONTRAK KEAMANAN (wajib dipatuhi route marketplace Tahap B):
//  - body.actor.user_id HANYA diisi oleh server marketplace dari sesi Supabase yang
//    sudah diverifikasi (supabase.auth.getUser() di route /api/worker/* atau /api/admin/*),
//    TIDAK PERNAH disalin dari body/query/header kiriman browser.
//  - Bentuk body: { action: string, params: object, actor: { user_id: uuid, label?: string } }.
//    Field actor lain diabaikan. Field tak dikenal di params dibuang (cleanParams).
//  - Body ditandatangani HMAC bridge (GATEWAY_BRIDGE_SECRET) dengan Request-Path yang
//    sesuai (/admin/action atau /worker/action) + Request-Id sekali pakai; tanda tangan untuk
//    satu path ditolak di path lain.
//  - actor.view_as_worker_id (hanya diisi route marketplace setelah memastikan administrator):
//    panel worker dibuka admin. VPS memeriksa ulang role administrator. Aksi baca = lihat;
//    aksi tulis = dijalankan ATAS NAMA worker itu (src/act-as.js): worker harus aktif, mode
//    bayangan tetap menolak, audit = admin sebagai pelaku + penanda atas_nama_worker.
//  - VPS tetap memverifikasi ulang role & status worker tiap request (resolveWorker), jadi
//    user_id milik worker nonaktif/resign selalu ditolak walau sesinya masih hidup.
// ═══════════════════════════════════════════════════════════

import { verifyBridgeSignature, rememberRequestId } from "../admin-api.js";
import { onBehalfActor, ACT_AS_BLOCKED_MSG } from "../act-as.js";
import { heartEnabled, heartShadow, SHADOW_REFUSE_MSG } from "./enabled.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DISABLED = { ok: false, message: "Heart belum aktif" };

// Mode bayangan: aksi admin yang tetap boleh (baca / sinkron / whitelist login).
// Semua aksi lain (kirim, split, assign, refund, payroll, resign, limit, status,
// setting, pricelist, blacklist, tambah/hapus worker, cancel/edit) DITOLAK.
export const SHADOW_ADMIN_ALLOWED = new Set(["heart_payroll", "heart_payroll_detail", "heart_shadow_sync", "heart_shadow_status", "heart_whitelist_set"]);
export function shadowRefusesAdmin(action, shadow = heartShadow()) {
  return shadow && !SHADOW_ADMIN_ALLOWED.has(action);
}
export function shadowRefusesWorker(action, readSet, shadow = heartShadow()) {
  return shadow && !readSet.has(action);
}

function cleanParams(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return {};
  const out = {};
  for (const [k, v] of Object.entries(p).slice(0, 40)) {
    if (!/^[a-z_0-9]{1,40}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, k === "items" ? 4000 : 300);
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
  if (shadowRefusesAdmin(action)) return respond(res, 403, { ok: false, message: SHADOW_REFUSE_MSG, shadow: true });
  const params = cleanParams(body?.params);
  if (params.order_id && !UUID_RE.test(params.order_id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  try {
    const { status = 200, ...rest } = (await fn(params, actor)) || {};
    console.log(`[heart/admin] ${action} by ${actor.label || "?"} → ${status} ${rest.message || ""}`);
    if (status >= 500 || (rest.ok === false && /^Gagal/.test(String(rest.message || "")))) {
      const { logHeartError } = await import("./actions.js");
      await logHeartError("admin", action, params.order_id, rest.message || `status ${status}`);
    }
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[heart/admin] ${action} error:`, e?.message || e);
    await (await import("./actions.js")).logHeartError("admin", action, params.order_id, e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}

const WORKER_PATH = "/worker/action";

// Validasi bentuk body /worker/action (lihat KONTRAK KEAMANAN di atas).
export function checkWorkerBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, message: "body tidak valid" };
  if (typeof body.action !== "string" || !/^[a-z_]{1,40}$/.test(body.action)) return { ok: false, status: 400, message: "action tidak valid" };
  if (body.params != null && (typeof body.params !== "object" || Array.isArray(body.params))) return { ok: false, status: 400, message: "params tidak valid" };
  const a = body.actor;
  if (!a || typeof a !== "object" || Array.isArray(a)) return { ok: false, status: 401, message: "unauthorized" };
  if (typeof a.user_id !== "string" || !UUID_RE.test(a.user_id)) return { ok: false, status: 401, message: "unauthorized" };
  // Mode lihat admin ("Buka panel" dari admin panel): web sudah memverifikasi
  // role administrator; VPS memeriksa ulang dan hanya mengizinkan aksi baca.
  if (a.view_as_worker_id != null) {
    if (typeof a.view_as_worker_id !== "string" || !UUID_RE.test(a.view_as_worker_id)) return { ok: false, status: 400, message: "view_as tidak valid" };
    return { ok: true, userId: a.user_id.toLowerCase(), viewAsWorkerId: a.view_as_worker_id.toLowerCase() };
  }
  return { ok: true, userId: a.user_id.toLowerCase() };
}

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
  const shape = checkWorkerBody(body);
  if (!shape.ok) return respond(res, shape.status, { ok: false, message: shape.message });
  const userId = shape.userId;
  const action = String(body?.action || "");
  const { HEART_WORKER_ACTIONS, HEART_WORKER_READ_ACTIONS, HEART_ADMIN_AS_BLOCKED, resolveWorker, resolveViewAsWorker } = await import("./actions.js");
  const fn = Object.prototype.hasOwnProperty.call(HEART_WORKER_ACTIONS, action) ? HEART_WORKER_ACTIONS[action] : null;
  if (!fn) return respond(res, 400, { ok: false, message: "action tidak dikenal" });
  const params = cleanParams(body?.params);
  if (params.order_id && !UUID_RE.test(params.order_id)) return respond(res, 400, { ok: false, message: "order_id tidak valid" });
  // Mode bayangan: aksi tulis ditolak untuk SEMUA (worker maupun admin atas nama worker).
  if (shadowRefusesWorker(action, HEART_WORKER_READ_ACTIONS)) return respond(res, 403, { ok: false, message: SHADOW_REFUSE_MSG, shadow: true });
  // Mode admin (view_as_worker_id + aksi tulis): administrator menjalankan aksi atas nama worker.
  const viewAs = shape.viewAsWorkerId || null;
  const isRead = HEART_WORKER_READ_ACTIONS.has(action);
  if (viewAs && !isRead && HEART_ADMIN_AS_BLOCKED.has(action)) return respond(res, 403, { ok: false, message: ACT_AS_BLOCKED_MSG });
  try {
    const { worker, error } = viewAs
      ? await resolveViewAsWorker(userId, viewAs, { write: !isRead }) // cek ulang administrator; tulis → worker harus aktif
      : await resolveWorker(userId, { readOnly: HEART_WORKER_READ_ACTIONS.has(action) }); // cek ulang tiap request (addendum #4); resigning hanya baca
    if (error) {
      const { status, ...rest } = error;
      return respond(res, status, rest);
    }
    const actor = !viewAs
      ? { user_id: userId, label: `worker:${worker.name}` }
      : isRead
        ? { user_id: userId, label: `admin-view:${worker.name}` }
        : onBehalfActor(userId, body?.actor?.label, worker);
    const { status = 200, ...rest } = (await fn(worker, params, actor)) || {};
    // Panel membaca admin_act untuk tahu VPS ini mendukung mode admin (VPS lama: tidak ada → tetap mode lihat).
    if (viewAs && action === "me" && rest.data && typeof rest.data === "object") rest.data.admin_act = worker.status === "active";
    if (!isRead || status >= 400) console.log(`[worker/action] ${action} by ${viewAs ? actor.label : worker.name} → ${status} ${rest.message || ""}`);
    return respond(res, status, rest);
  } catch (e) {
    console.error(`[worker/action] ${action} error:`, e?.message || e);
    await (await import("./actions.js")).logHeartError("worker", action, params.order_id, e);
    return respond(res, 500, { ok: false, message: "server error" });
  }
}
