// ═══════════════════════════════════════════════════════════
// Joki (Sky) — aksi bersama admin (/admin/action jsky_*), worker
// (/worker/joki/action), pembeli (/joki/buyer) dan cron. Port logika Apps Script
// lama (JokiStore_Automation) di atas orders + jsky_* (DESIGN Joki §4).
//
// Aturan (pola src/heart/actions.js):
// - Guard status atomik: UPDATE memakai .eq()/.in() status yang diharapkan;
//   operasi multi-tabel lewat RPC Postgres (row lock, migrasi 2026121504).
// - Setiap mutasi menulis admin_audit_log (source jsky_admin / jsky_worker /
//   jsky_cron / jsky_buyer). Isi kredensial TIDAK PERNAH masuk audit/log.
// - Worker dicek ulang tiap request (role 'worker' + jsky_workers.status 'active').
// - Kepemilikan order worker = worker efektif (SplitTo || Worker, seperti lama).
// - Hasil: { status, ok, message, data? }.
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import { supabase } from "../supabase.js";
import * as L from "./logic.js";
import { withRequestClaim, outcomeUnknown } from "../request-claim.js";
import { withOnBehalf, actAsStatusRefusal } from "../act-as.js";
import * as LG from "./legacy.js";
import * as C from "./cred.js";
import * as N from "./notify.js";
import { redactText } from "./redact.js";
import { JOKI_SLUG, JOKI_SUPPLIER } from "./hooks.js";

export const BUCKET = "joki-proof";
const SIGNED_TTL = 3600;
const ok = (message, data) => ({ status: 200, ok: true, message, data });
const refuse = (message, status = 409) => ({ status, ok: false, message });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s) => UUID_RE.test(String(s || ""));
const side = (p, label) => Promise.resolve(p).catch((e) => console.warn(`[joki] ${label} gagal:`, e?.message || e));

// ── Dependensi (tes menyuntik PGlite + storage tiruan + jam + notif) ──
let D = { db: null, storage: null, now: null, notify: null, env: null, recordAlert: null, orderActions: null, isOwner: null };
export function _setDeps(d = {}) {
  D = { ...D, ...d };
  settingsCache = null;
  othersCache = null;
  payCache = null;
  extrasReady = null;
}
const sb = () => D.db || supabase;
const bucket = () => (D.storage || sb().storage).from(BUCKET);
const nowDate = () => (D.now ? new Date(D.now()) : new Date());
const nowIso = () => nowDate().toISOString();
const envOf = () => D.env || process.env;
const NT = () => D.notify || N;
const orderActions = async () => D.orderActions || (await import("../order-actions.js"));
const by = (actor) => (isUuid(actor?.user_id) ? actor.user_id : null);

// ── Settings (cache 30 dtk) ────────────────────────────────
let settingsCache = null;
let settingsAt = 0;
export async function getSettings(force = false) {
  if (!force && settingsCache && Date.now() - settingsAt < 30_000) return settingsCache;
  const { data } = await sb().from("jsky_settings").select("key, value");
  const s = {};
  for (const r of data || []) s[r.key] = r.value;
  const num = (k, d) => (s[k] === undefined || s[k] === null || s[k] === "" || !Number.isFinite(Number(s[k])) ? d : Number(s[k]));
  const rh = num("reset_hour_wib", 15);
  settingsCache = {
    raw: s,
    resetHour: Number.isInteger(rh) && rh >= 0 && rh <= 23 ? rh : 15,
    inrushDeadline: num("inrush_deadline_hour", 11),
    inrushFee: num("inrush_fee_idr", 5000),
    rateMode: String(s.rate_mode || "perservice").toLowerCase() === "percentage" ? "percentage" : "perservice",
    workerPct: num("worker_pct", 70) > 0 && num("worker_pct", 70) < 100 ? num("worker_pct", 70) : 70,
    storeOpen: String(s.store_open ?? "true") !== "false",
    rrLast: num("rr_last", -1),
  };
  settingsAt = Date.now();
  return settingsCache;
}
async function setSetting(key, value) {
  const { error } = await sb().from("jsky_settings").upsert({ key, value: value == null ? null : String(value), updated_at: nowIso() });
  settingsCache = null;
  if (error) throw new Error(`setting ${key}: ${error.message}`);
}

// ── Audit & log error ──────────────────────────────────────
async function audit(actor, source, action, orderId, before, after) {
  try {
    const { error } = await sb().from("admin_audit_log").insert({ admin_user_id: by(actor), admin_label: actor?.label || source, source, action, order_id: isUuid(orderId) ? orderId : null, before: before ?? null, after: withOnBehalf(after, actor) });
    if (error) console.warn(`[joki] audit gagal (${action}):`, error.message);
  } catch (e) {
    console.warn(`[joki] audit gagal (${action}):`, e?.message || e);
  }
}
export async function logJokiError(source, action, orderId, err, detail = null) {
  try {
    const message = String(err?.message || err || "error").replace(/(token|secret|pin|password|privkey)\s*[=:]\s*\S+/gi, "$1=***").slice(0, 500);
    await sb().from("jsky_error_logs").insert({ source: String(source || "?").slice(0, 40), action: action ? String(action).slice(0, 60) : null, order_id: isUuid(orderId) ? orderId : null, message, detail: detail && typeof detail === "object" ? detail : null });
  } catch {}
}
async function alertOwner(html, meta = {}) {
  return NT().notifyJokiOwner(html, meta, { recordAlert: D.recordAlert || undefined, env: envOf() });
}

// ── Loader ─────────────────────────────────────────────────
const ORDER_COLS = "id, order_code, status, user_id, phone, email, game_slug, supplier, product_name, product_price_idr, subtotal_idr, total_idr, voucher_code, voucher_discount_idr, payment_method, payment_meta, custom_data, created_at, paid_at, fulfilled_at, refunded_at, updated_at";
async function pageAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function loadOrder(id) {
  if (!isUuid(id)) return null;
  const { data } = await sb().from("orders").select(ORDER_COLS).eq("id", id).maybeSingle();
  return data && (data.game_slug === JOKI_SLUG || data.supplier === JOKI_SUPPLIER) ? data : null;
}
async function loadJ(id) {
  if (!isUuid(id)) return null;
  const { data } = await sb().from("jsky_orders").select("*").eq("order_id", id).maybeSingle();
  return data || null;
}
async function loadWorkers() {
  const { data } = await sb().from("jsky_workers").select("*").order("sort_order").order("created_at");
  return data || [];
}
async function loadWorker(id) {
  if (!isUuid(id)) return null;
  const { data } = await sb().from("jsky_workers").select("*").eq("id", id).maybeSingle();
  return data || null;
}
let othersCache = null;
let othersAt = 0;
/** getOtherServiceNames: produk joki-sky kategori other + nama lama. */
async function otherNames() {
  if (othersCache && Date.now() - othersAt < 60_000) return othersCache;
  const { data } = await sb().from("products").select("name, sort_order").eq("supplier", JOKI_SUPPLIER).eq("category", "other").order("sort_order");
  othersCache = L.otherServiceNames((data || []).map((p) => p.name));
  othersAt = Date.now();
  return othersCache;
}
async function ratesMap() {
  const { data } = await sb().from("jsky_rates").select("service, rate_idr");
  return Object.fromEntries((data || []).map((r) => [r.service, Number(r.rate_idr) || 0]));
}
async function proofsOf(orderIds, { withDeleted = false } = {}) {
  const ids = [...new Set(orderIds.filter(Boolean))];
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    let q = () => {
      let b = sb().from("jsky_proofs").select("id, order_id, worker_id, service, day, legacy_day, is_bonus, storage_path, legacy_url, notes, uploaded_at, deleted_at, source").in("order_id", ids.slice(i, i + 200));
      if (!withDeleted) b = b.is("deleted_at", null);
      return b.order("id");
    };
    out.push(...(await pageAll(q)));
  }
  return out;
}
// ── Foto tambahan per slot (jsky_proof_extras, migrasi 2026122101) ──
// Tabel belum ada (migrasi belum di-apply) → dianggap tidak ada foto tambahan & fitur mati;
// semua alur lama tetap jalan.
export function isMissingTable(error) {
  const m = `${error?.code || ""} ${error?.message || ""}`;
  return /PGRST205|42P01|could not find the table|relation .* does not exist/i.test(m);
}
let extrasReady = null; // null = belum dicek, false = tabel belum ada (dicek ulang tiap 60 dtk)
let extrasCheckedAt = 0;
function noteExtras(ready) {
  extrasReady = ready;
  extrasCheckedAt = Date.now();
}
/** Foto tambahan aktif milik bukti-bukti ini → { ready, rows }. Tidak pernah melempar. */
async function extrasOf(proofIds) {
  const ids = [...new Set((proofIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  if (extrasReady === false && Date.now() - extrasCheckedAt < 60_000) return { ready: false, rows: [] };
  if (!ids.length) return { ready: extrasReady !== false, rows: [] };
  const out = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await sb().from("jsky_proof_extras").select("id, proof_id, order_id, worker_id, storage_path, notes, uploaded_at").in("proof_id", ids.slice(i, i + 200)).is("deleted_at", null).order("uploaded_at").order("id").limit(5000);
    if (error) {
      if (isMissingTable(error)) noteExtras(false);
      else console.warn("[joki] baca foto tambahan gagal:", error.message);
      return { ready: false, rows: [] };
    }
    out.push(...(data || []));
  }
  noteExtras(true);
  return { ready: true, rows: out };
}
// Satu file = satu baris. taken = path pernah dirujuk baris MANA PUN (aktif / terhapus);
// live = masih dirujuk baris aktif. Dipakai supaya (a) path lama tidak bisa dicatat ulang dan
// (b) file yang masih dipakai slot lain TIDAK PERNAH ikut dihapus dari bucket.
// Gagal membaca = dianggap dirujuk (arah aman: jangan catat, jangan hapus).
async function pathRefs(path) {
  const out = { taken: false, live: false };
  if (!path) return out;
  const a = await sb().from("jsky_proofs").select("id, deleted_at").eq("storage_path", path).limit(20);
  if (a.error) return { taken: true, live: true };
  const b = await sb().from("jsky_proof_extras").select("id, deleted_at").eq("storage_path", path).limit(20);
  if (b.error && !isMissingTable(b.error)) return { taken: true, live: true };
  const rows = [...(a.data || []), ...(b.data || [])];
  out.taken = rows.length > 0;
  out.live = rows.some((r) => !r.deleted_at);
  return out;
}
/** Hapus file dari bucket HANYA bila tidak ada baris aktif yang masih merujuknya. */
async function removeFileIfUnused(path, label) {
  if (!path) return false;
  if ((await pathRefs(path)).live) return false;
  await side(bucket().remove([path]), label);
  return true;
}
const PATH_USED_MSG = "Foto ini sudah tercatat — pilih foto lalu unggah lagi.";
// Path foto tambahan yang DIKELUARKAN server untuk worker + slot ini (proof_extra_upload_url).
// proof_extra_commit hanya menerima path dari daftar ini → path foto lain (mis. foto utama)
// tidak bisa "didaftarkan". In-memory (1 proses VPS); VPS restart di sela unggah → ulangi unggah.
const EXTRA_URL_TTL_MS = 2 * 3600_000;
const issuedExtra = new Map();
function issueExtraPath(path, workerId, proofId) {
  const t = nowDate().getTime();
  for (const [k, v] of issuedExtra) if (t - v.at > EXTRA_URL_TTL_MS) issuedExtra.delete(k);
  issuedExtra.set(path, { workerId, proofId, at: t });
}
function extraPathIssued(path, workerId, proofId) {
  const v = issuedExtra.get(path);
  return !!v && v.workerId === workerId && v.proofId === proofId && nowDate().getTime() - v.at <= EXTRA_URL_TTL_MS;
}
export function _resetIssuedExtra() {
  issuedExtra.clear();
}
const nameMap = (workers) => Object.fromEntries((workers || []).map((w) => [w.id, w.name]));
/** Slot per order dari bukti (port getSlotsForOrder). */
async function slotsFor(j, proofs = null, names = null) {
  const ps = proofs || (await proofsOf([j.order_id]));
  const nm = names || nameMap(await loadWorkers());
  const others = await otherNames();
  return L.slotsForOrder(j, ps.map((p) => ({ ...p, worker_name: nm[p.worker_id] || "" })), others);
}
/** Worker efektif (SplitTo || Worker lama). */
export const effectiveWorkerId = (j) => j?.split_worker_id || j?.worker_id || null;
const itemsBase = (j) => (j.items || []).reduce((a, i) => a + (Number(i.unit_idr) || 0) * (Number(i.qty) || 0), 0);

// ── Worker auth (per request) ───────────────────────────────
// readOnly=true (aksi BACA: antrean/riwayat/upah): worker 'resigning' tetap boleh melihat.
// Aksi tulis untuk resigning tetap ditolak di sini DAN di workerCanAct.
export async function resolveWorker(userId, { readOnly = false } = {}) {
  if (!isUuid(userId)) return { error: refuse("unauthorized", 403) };
  const { data: role } = await sb().from("user_roles").select("role").eq("user_id", userId).maybeSingle();
  if (role?.role !== "worker") return { error: refuse("Bukan worker", 403) };
  const { data: w } = await sb().from("jsky_workers").select("*").eq("user_id", userId).maybeSingle();
  if (!w) return { error: refuse("Worker Joki tidak terdaftar", 403) };
  if (w.status === "resigning") return readOnly ? { worker: w } : { error: refuse("Akun resigning — tidak bisa beraksi.", 403) };
  if (w.status !== "active") return { error: refuse("Akun worker nonaktif", 403) };
  return { worker: w };
}
// Mode lihat / mode admin (lihat src/act-as.js). write=true = aksi atas nama worker → worker harus 'active'.
export async function resolveViewAsWorker(adminUserId, workerId, { write = false } = {}) {
  if (!isUuid(adminUserId) || !isUuid(workerId)) return { error: refuse("unauthorized", 403) };
  const { data: role } = await sb().from("user_roles").select("role").eq("user_id", adminUserId).eq("role", "administrator").maybeSingle();
  if (!role) return { error: refuse("Bukan admin", 403) };
  const w = await loadWorker(workerId);
  if (!w) return { error: refuse("Worker tidak ditemukan", 404) };
  if (write) {
    const why = actAsStatusRefusal(w);
    if (why) return { error: refuse(why, 403) };
  }
  return { worker: w };
}
// Aksi worker yang TIDAK boleh dijalankan admin atas nama worker: membuka kredensial pembeli
// (admin memakai alur sendiri yang diaudit: jsky_reveal_credentials di detail order admin).
export const JOKI_ADMIN_AS_BLOCKED = new Set(["reveal_credentials"]);
export const JOKI_ADMIN_AS_REVEAL_MSG = "Mode admin: password pembeli dibuka dari detail order di panel admin (tercatat), bukan dari panel worker.";

// ═══ ROUTER (findWorker + markOrderPaid lama) ═══════════════
async function notifyAssigned(worker, order, j, kind, split = null) {
  let prevCode = null;
  if (j.reorder_of) {
    const { data } = await sb().from("orders").select("order_code").eq("id", j.reorder_of).maybeSingle();
    prevCode = data?.order_code || null;
  }
  const r = await NT().sendJoki(worker.tg_chat_id, NT().buildAssignMessage({ order, j, kind, prevCode, split, now: nowDate(), env: envOf() }), { env: envOf() });
  if (r?.ok && r.messageId) await sb().from("jsky_orders").update({ worker_tg_chat_id: String(worker.tg_chat_id), worker_tg_message_id: r.messageId }).eq("order_id", j.order_id);
  // Terkirim (dengan/tanpa message id) → tandai supaya cron notif ulang tidak mengirim lagi.
  if (r?.ok) await markNotifyDelivered(j.order_id, worker.id);
}
async function deleteNotif(j) {
  if (j?.worker_tg_chat_id && j?.worker_tg_message_id) await side(NT().deleteJokiMessage(j.worker_tg_chat_id, j.worker_tg_message_id, { env: envOf() }), "hapus notif");
}

let routerBusy = false;
export async function runRouter(actor = { label: "router" }) {
  if (routerBusy) return ok("router sedang jalan", { skipped: true });
  routerBusy = true;
  try {
    const st = await getSettings(true);
    const waiting = await pageAll(() => sb().from("jsky_orders").select("*").eq("queue_status", "waiting").is("worker_id", null).order("created_at"));
    if (!waiting.length) return ok("tidak ada antrean", { assigned: 0 });
    const orders = {};
    const ids = waiting.map((j) => j.order_id);
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await sb().from("orders").select(ORDER_COLS).in("id", ids.slice(i, i + 200)).in("status", ["paid", "fulfilling"]);
      for (const o of data || []) if (o.paid_at) orders[o.id] = o;
    }
    const workers = await loadWorkers();
    const rates = await ratesMap();
    let last = st.rrLast;
    let assigned = 0;
    const noWorker = [];
    for (const j of waiting) {
      const order = orders[j.order_id];
      if (!order) continue; // belum dibayar
      if (j.complaint === "refund_request") continue; // menunggu keputusan admin
      let prevWorkerId = null;
      if (j.reorder_of) {
        const { data: prev } = await sb().from("jsky_orders").select("worker_id").eq("order_id", j.reorder_of).maybeSingle();
        prevWorkerId = prev?.worker_id || null;
      }
      const r = L.routeOrder({ j, workers, prevWorkerId, last });
      if (!r.worker) {
        if (!j.no_worker_alert_at) noWorker.push({ j, order, reason: r.reason });
        continue;
      }
      const snap = j.worker_cost_snap != null ? Number(j.worker_cost_snap) : L.costSnapshot({ mode: st.rateMode, pct: st.workerPct, label: j.product_label, rates, baseIdr: itemsBase(j) || Number(order.subtotal_idr ?? order.product_price_idr ?? 0), rushBonus: Number(j.rush_bonus_idr) || 0 });
      const { data: res, error } = await sb().rpc("jsky_assign", { p_order: j.order_id, p_worker: r.worker.id, p_snap: snap, p_rates_version: L.ratesVersion(nowDate()) });
      if (error || !res?.ok) continue;
      if (r.kind === "new") {
        last = r.nextIndex;
        await setSetting("rr_last", last);
      }
      assigned++;
      await audit(actor, "jsky_cron", "jsky_assign", j.order_id, { queue_status: "waiting" }, { worker: r.worker.name, kind: r.kind, worker_cost_snap: res.worker_cost_snap });
      const fresh = await loadJ(j.order_id);
      await side(notifyAssigned(r.worker, order, fresh || j, r.kind === "reorder" ? "reorder" : "new"), "notif worker");
    }
    if (noWorker.length) {
      const lines = noWorker.map(({ j, order, reason }) => `• <code>${N.esc(order.order_code)}</code> ${N.esc(j.product_label)}${reason === "inrush_closed" ? " (In Rush — semua worker tutup In Rush)" : ""}`);
      await side(alertOwner(`⚠️ <b>Joki: belum ada worker tersedia</b>\n${lines.join("\n")}\nOrder tetap dibayar & menunggu di antrean.`, { title: "Joki: belum ada worker tersedia" }), "alert no worker");
      await sb().from("jsky_orders").update({ no_worker_alert_at: nowIso() }).in("order_id", noWorker.map((x) => x.j.order_id));
    }
    return ok(`router: ${assigned} order di-assign`, { assigned, no_worker: noWorker.length });
  } finally {
    routerBusy = false;
  }
}

// ═══ WORKER ═════════════════════════════════════════════════
function workerSelf(w) {
  return { id: w.id, name: w.name, status: w.status, work_status: w.work_status, open: { cr: !!w.open_cr, other: !!w.open_other, inrush: !!w.open_inrush }, telegram_linked: !!w.tg_chat_id, wa_group_url: w.wa_group_url || null };
}
async function workerMe(w) {
  const st = await getSettings();
  const now = nowDate();
  const { shadowStatus } = await import("./shadow.js");
  return ok("me", {
    worker: workerSelf(w),
    reset_hour_wib: st.resetHour,
    next_reset_at: nextResetAt(now, st.resetHour).toISOString(),
    inrush_window: L.inRushWindow(now, st.resetHour, st.inrushDeadline),
    server_time: now.toISOString(),
    // Worker hanya perlu tahu mode bayangan aktif + kapan terakhir sinkron OK (tanpa error mentah).
    shadow: workerShadowView(await shadowStatus(sb())),
  });
}
export function workerShadowView(s) {
  return s?.on ? { on: true, last_ok_at: s.last_ok_at || null } : { on: false };
}
export function nextResetAt(now, resetHour) {
  const w = new Date(now.getTime() + L.WIB_OFFSET_MS);
  const r = new Date(Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate(), resetHour, 0, 0) - L.WIB_OFFSET_MS);
  return r.getTime() > now.getTime() ? r : new Date(r.getTime() + 864e5);
}
/** Order yang dipegang worker sebagai worker efektif. */
// splitOrigin=true (riwayat saja): juga order dengan worker_id = worker walau sudah di-split ke
// worker lain — worker asli tetap menerima sebagian upah order itu. Read-only (ownJ tetap pakai
// worker efektif, jadi aksi/detail order tetap ditolak).
async function heldOrders(workerId, statuses, { splitOrigin = false } = {}) {
  const a = await pageAll(() => {
    let q = sb().from("jsky_orders").select("*").eq("worker_id", workerId);
    if (!splitOrigin) q = q.is("split_worker_id", null);
    return q.in("queue_status", statuses).order("created_at");
  });
  const b = await pageAll(() => sb().from("jsky_orders").select("*").eq("split_worker_id", workerId).in("queue_status", statuses).order("created_at"));
  const seen = new Set();
  return [...a, ...b].filter((j) => (seen.has(j.order_id) ? false : seen.add(j.order_id))).sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)));
}
async function orderMeta(ids) {
  const out = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 200) {
    const { data } = await sb().from("orders").select("id, order_code, phone, email, status, paid_at").in("id", uniq.slice(i, i + 200));
    for (const o of data || []) out[o.id] = o;
  }
  return out;
}
// Kode order sebelumnya untuk order reorder (kode web; fallback ID lama).
async function prevCodes(rows) {
  const ids = [...new Set((rows || []).map((j) => j.reorder_of).filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data } = await sb().from("orders").select("id, order_code").in("id", chunk);
    for (const o of data || []) if (o.order_code) out[o.id] = o.order_code;
    const missing = chunk.filter((id) => !out[id]);
    if (missing.length) {
      const { data: js } = await sb().from("jsky_orders").select("order_id, legacy_record_id").in("order_id", missing);
      for (const x of js || []) if (x.legacy_record_id) out[x.order_id] = x.legacy_record_id;
    }
  }
  return out;
}
/** Upah worker di order berjalan (port getWorkerData: proporsional slot yang ia upload). */
function earnedSoFar(j, slots, workerName, rates) {
  const rate = j.worker_cost_snap != null && Number(j.worker_cost_snap) >= 0 ? Number(j.worker_cost_snap) : LG.calcProductRate(j.product_label, rates);
  const total = L.servicesTotal(slots);
  let mine = 0;
  for (const s of slots.services) for (const x of s.slots) if (x.worker === workerName) mine++;
  for (const x of slots.bonus) if (x.worker === workerName) mine++;
  return total > 0 ? Math.min(rate, Math.round((rate / total) * mine)) : 0;
}
async function workerQueue(w) {
  const rows = await heldOrders(w.id, ["running"]);
  const meta = await orderMeta(rows.map((j) => j.order_id));
  const prev = await prevCodes(rows);
  const proofs = await proofsOf(rows.map((j) => j.order_id));
  const workers = await loadWorkers();
  const names = nameMap(workers);
  const rates = await ratesMap();
  const others = await otherNames();
  const st = await getSettings();
  const next = nextResetAt(nowDate(), st.resetHour);
  const lastReset = next.getTime() - 864e5;
  const orders = rows.map((j) => {
    const ps = proofs.filter((p) => p.order_id === j.order_id).map((p) => ({ ...p, worker_name: names[p.worker_id] || "" }));
    const slots = L.slotsForOrder(j, ps, others);
    const view = L.workerOrderView(j, meta[j.order_id], { slots: slotSummary(slots, w.name), isSplitHolder: j.split_worker_id === w.id, workerNames: namesForWorker(names, w.id), payrollEarned: earnedSoFar(j, slots, w.name, rates), prevCode: prev[j.reorder_of] });
    const cap = L.elapsedSkyDays(j.assigned_at, nowDate(), st.resetHour);
    return { ...view, ...L.dueToday({ j, slots, proofs: ps, lastResetMs: lastReset }), upload_cap: cap, behind: L.uploadBehind(slots, cap) };
  });
  return ok("queue", { orders, reset_hour_wib: st.resetHour, next_reset_at: next.toISOString() });
}
/** Slot untuk tampilan (tanpa nomor baris sheet). */
// Panel worker: nama worker lain disamarkan (sama dengan Heart). selfName kosong = admin (nama utuh).
const OTHER_WORKER = "Worker lain";
function maskOther(name, selfName) {
  if (selfName == null || !name) return name;
  return name === selfName ? name : OTHER_WORKER;
}
function namesForWorker(names, selfId) {
  const out = {};
  for (const [id, nm] of Object.entries(names)) out[id] = id === selfId ? nm : OTHER_WORKER;
  return out;
}
function slotSummary(s, selfName = null) {
  const prog = L.slotProgress(s);
  const m = (x) => ({ day: x.day, worker: maskOther(x.worker, selfName) });
  return {
    services: s.services.map((x) => ({ service: x.service, total: x.total, uploaded: x.uploaded, slots: x.slots.map(m) })),
    bonus_services: s.bonusServices.map((x) => ({ service: x.service, qty: x.qty, total: x.total, uploaded: x.uploaded, slots: x.slots.map(m) })),
    extra: s.bonus.map((x) => ({ service: x.service, day: x.day, worker: maskOther(x.worker, selfName) })),
    required: prog.required,
    done: prog.done,
    complete: prog.complete,
  };
}
async function ownJ(w, orderId) {
  if (!isUuid(orderId)) return { error: refuse("order_id tidak valid", 400) };
  const j = await loadJ(orderId);
  // Order milik worker lain / tidak ada → jawaban sama (tidak bocor keberadaan).
  if (!j || effectiveWorkerId(j) !== w.id) return { error: refuse("Order tidak ditemukan", 404) };
  return { j };
}
/** Bukti → baris tampilan + URL sementara (storage) / URL lama apa adanya. */
async function proofViews(proofs, names, { resetHour = null, forWorkerId = null } = {}) {
  // Foto tambahan slot (bukan slot baru): ikut ditampilkan di semua tampilan bukti.
  const ex = await extrasOf(proofs.map((p) => p.id));
  const byProof = {};
  for (const e of ex.rows) (byProof[e.proof_id] ||= []).push(e);
  const paths = [...proofs.filter((p) => p.storage_path).map((p) => p.storage_path), ...ex.rows.map((e) => e.storage_path)];
  const urls = {};
  for (let i = 0; i < paths.length; i += 100) {
    const { data } = await bucket().createSignedUrls(paths.slice(i, i + 100), SIGNED_TTL);
    for (const r of data || []) if (r?.signedUrl) urls[r.path] = r.signedUrl;
  }
  const now = nowDate();
  return proofs.map((p) => {
    const mine = byProof[p.id] || [];
    return {
      id: p.id,
      service: p.service,
      day: p.day ?? p.legacy_day,
      is_bonus: !!p.is_bonus,
      worker: names[p.worker_id] || null,
      url: p.storage_path ? urls[p.storage_path] || null : p.legacy_url || null,
      legacy: !p.storage_path,
      notes: p.notes || null,
      uploaded_at: p.uploaded_at,
      extras: mine.map((e) => ({
        id: e.id,
        url: urls[e.storage_path] || null,
        notes: e.notes || null,
        uploaded_at: e.uploaded_at,
        ...(forWorkerId ? { can_delete: e.worker_id === forWorkerId && LG.canDeleteByTime(e.uploaded_at, now, resetHour ?? 14) } : {}),
      })),
      ...(forWorkerId
        ? {
            can_delete: p.worker_id === forWorkerId && !!p.storage_path && LG.canDeleteByTime(p.uploaded_at, now, resetHour ?? 14),
            // "Tambah foto": slot milik sendiri (hari berapa pun), belum mencapai batas, fitur aktif.
            can_add_extra: ex.ready && p.worker_id === forWorkerId && p.day != null && mine.length < L.JOKI_EXTRA_PHOTOS_MAX,
          }
        : {}),
    };
  });
}
async function workerOrderDetail(w, p) {
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return error;
  const st = await getSettings();
  const meta = await orderMeta([j.order_id]);
  const proofs = await proofsOf([j.order_id]);
  const workers = await loadWorkers();
  const names = nameMap(workers);
  const slots = await slotsFor(j, proofs, names);
  const prev = await prevCodes([j]);
  const view0 = L.workerOrderView(j, meta[j.order_id], { slots: slotSummary(slots, w.name), isSplitHolder: j.split_worker_id === w.id, workerNames: namesForWorker(names, w.id), payrollEarned: earnedSoFar(j, slots, w.name, await ratesMap()), prevCode: prev[j.reorder_of] });
  const cap = L.elapsedSkyDays(j.assigned_at, nowDate(), st.resetHour);
  const view = { ...view0, upload_cap: cap, behind: L.uploadBehind(slots, cap) };
  const { data: cred } = await sb().from("jsky_credentials").select("purged_at, ciphertext").eq("order_id", j.order_id).maybeSingle();
  return ok("detail", {
    order: view,
    proofs: await proofViews(proofs, namesForWorker(names, w.id), { resetHour: st.resetHour, forWorkerId: w.id }),
    credentials: j.login_method === "login" ? { available: !!cred?.ciphertext && j.queue_status === "running", purged: !!cred?.purged_at } : null,
    reset_hour_wib: st.resetHour,
  });
}

function workerCanAct(w) {
  if (w.status === "resigning") return "Akun resigning — tidak bisa beraksi.";
  if (w.status !== "active") return "Akun worker nonaktif.";
  return null;
}
async function uploadContext(w, p) {
  const lock = workerCanAct(w);
  if (lock) return { error: refuse(lock, 403) };
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return { error };
  const order = await loadOrder(j.order_id);
  if (j.queue_status !== "running" || !order || !["paid", "fulfilling"].includes(order.status)) return { error: refuse(`Order sudah ${j.queue_status === "done" ? "selesai" : j.queue_status}, tidak bisa upload.`) };
  if (j.complaint === "refund") return { error: refuse("Order sudah di-refund, tidak bisa upload.") };
  const isBonus = p.is_bonus === true || String(p.is_bonus) === "true";
  const day = Number(p.day);
  const service = String(p.service || "").trim().slice(0, 80);
  const proofs = await proofsOf([j.order_id]);
  const slots = await slotsFor(j, proofs);
  const st = await getSettings();
  const dayStart = skyDayStart(nowDate(), st.resetHour);
  // Susulan boleh: batas = jumlah hari Sky sejak diterima (hari diterima = hari ke-1).
  const cap = L.elapsedSkyDays(j.assigned_at, nowDate(), st.resetHour);
  const why = L.slotUploadError({ order: j, slots, service, day, isBonus, others: await otherNames(), resetHour: st.resetHour, cap });
  if (why) return { error: refuse(why, 400) };
  // Batas atomik untuk RPC: jumlah baris bukti aktif layanan ini sekarang + sisa jatah (cap −
  // slot terisi versi JS). RPC hanya menolak bila ada upload lain bersamaan (balapan).
  let maxSlots = null;
  if (cap != null) {
    const raw = proofs.filter((x) => !x.deleted_at && (x.storage_path || x.legacy_url) && x.service === service && !!x.is_bonus === isBonus).length;
    maxSlots = raw + Math.max(0, cap - L.uploadedCount(slots, service, isBonus));
  }
  return { j, order, isBonus, day, service, dayStart, resetHour: st.resetHour, cap, maxSlots };
}
/** Awal hari Sky berjalan (reset terakhir, jam reset_hour_wib WIB). */
export function skyDayStart(now, resetHour) {
  return new Date(nextResetAt(now, resetHour).getTime() - 864e5);
}
// Batas permintaan URL unggah per worker (anti file yatim massal): 30 / menit (in-memory, 1 proses VPS).
export const UPLOAD_URL_LIMIT = { max: 30, windowMs: 60_000 };
const uploadHits = new Map();
export function _resetUploadLimit() {
  uploadHits.clear();
}
function uploadRateLimited(workerId) {
  const t = nowDate().getTime();
  const arr = (uploadHits.get(workerId) || []).filter((x) => t - x < UPLOAD_URL_LIMIT.windowMs);
  if (arr.length >= UPLOAD_URL_LIMIT.max) {
    uploadHits.set(workerId, arr);
    return true;
  }
  arr.push(t);
  uploadHits.set(workerId, arr);
  if (uploadHits.size > 500) for (const [k, v] of uploadHits) if (!v.length || t - v[v.length - 1] >= UPLOAD_URL_LIMIT.windowMs) uploadHits.delete(k);
  return false;
}
// Langkah 1: URL unggah sementara (bucket privat). Web mengompres foto (≤5 MB) lalu PUT ke URL ini.
async function proofUploadUrl(w, p, actor) {
  if (uploadRateLimited(w.id)) return refuse("Terlalu banyak permintaan unggah. Tunggu 1 menit lalu coba lagi.", 429);
  const c = await uploadContext(w, p);
  if (c.error) return c.error;
  const path = L.proofPath(c.j.order_id, c.service, c.day, c.isBonus, crypto.randomUUID());
  const { data, error } = await bucket().createSignedUploadUrl(path);
  if (error || !data) return refuse(`Gagal membuat URL unggah: ${String(error?.message || "?").slice(0, 120)}`, 502);
  return ok("upload_url", { path, signed_url: data.signedUrl, token: data.token, max_bytes: 5 * 1024 * 1024 });
}
// RPC baru (2026121601) punya p_max_slots. Bila migrasi belum di-apply (fungsi lama, tanpa
// parameter itu) → panggil ulang tanpa p_max_slots; batas hari tetap dicek di uploadContext (JS).
export function isMissingRpcSignature(error) {
  const m = `${error?.code || ""} ${error?.message || ""}`;
  return /PGRST202|could not find the function|function .* does not exist/i.test(m);
}
async function proofInsertRpc(args) {
  const r = await sb().rpc("jsky_proof_insert", args);
  if (r.error && args.p_max_slots !== undefined && isMissingRpcSignature(r.error)) {
    const { p_max_slots: _m, ...old } = args;
    return sb().rpc("jsky_proof_insert", old);
  }
  return r;
}
// Langkah 2: catat bukti setelah file benar-benar ada di Storage (port uploadSlot + auto-complete).
async function proofCommit(w, p, actor) {
  const c = await uploadContext(w, p);
  if (c.error) return c.error;
  const path = String(p.path || "");
  if (!L.proofPathValid(path, c.j.order_id, c.service, c.day, c.isBonus)) return refuse("Path foto tidak valid", 400);
  const dir = path.slice(0, path.lastIndexOf("/"));
  const file = path.slice(path.lastIndexOf("/") + 1);
  const { data: listed } = await bucket().list(dir, { search: file, limit: 5 });
  if (!(listed || []).some((f) => f.name === file)) return refuse("Foto belum terunggah — ulangi unggah.", 400);
  // File harus BARU: path yang sudah dirujuk baris lain tidak dicatat lagi (dan tidak dihapus).
  if ((await pathRefs(path)).taken) return refuse(PATH_USED_MSG, 409);
  const [notes] = redactText(String(p.notes || "").slice(0, 200));
  // Insert lewat RPC atomik: order running + dipegang worker efektif + belum di-refund + slot
  // terisi layanan ini < jumlah hari Sky sejak diterima (p_max_slots, migrasi 2026121601) —
  // dicek di bawah kunci baris order.
  const { data: ins, error } = await proofInsertRpc({ p_order: c.j.order_id, p_worker: w.id, p_service: c.service, p_day: c.day, p_is_bonus: c.isBonus, p_path: path, p_notes: notes || null, p_by: by(actor), p_day_start: null, p_uploaded_at: nowIso(), p_max_slots: c.maxSlots });
  if (error || !ins?.ok) {
    // 'duplicate' = path / slot sudah tercatat (mis. permintaan kembar): file itu mungkin foto
    // yang SAH → jangan pernah dihapus di sini. Penolakan lain: hapus hanya bila tak dirujuk.
    if (ins?.code !== "duplicate") await removeFileIfUnused(path, "hapus foto ditolak");
    if (error) return refuse(`Gagal menyimpan: ${String(error.message).slice(0, 120)}`);
    const msg = {
      duplicate: `Hari ${c.day} sudah ada untuk ${c.isBonus ? "bonus " : ""}${c.service}.`,
      day_limit: L.dayLimitMessage(c.service, c.isBonus, c.resetHour),
      day_cap: L.dayCapMessage(c.service, c.isBonus, c.cap, c.resetHour),
      refunded: "Order sudah di-refund, tidak bisa upload.",
      not_running: `Order sudah ${ins?.status === "done" ? "selesai" : ins?.status || "berubah"}, tidak bisa upload.`,
      not_holder: "Order ini sudah tidak kamu pegang.",
      worker_inactive: "Akun worker tidak aktif.",
      order_status: "Status order berubah, tidak bisa upload.",
    }[ins?.code];
    return refuse(msg || "Gagal menyimpan, muat ulang.", ins?.code === "not_holder" ? 403 : 409);
  }
  const row = { id: ins.id };
  payCache = null;
  await audit(actor, "jsky_worker", "jsky_proof_upload", c.j.order_id, null, { proof_id: row.id, service: c.service, day: c.day, bonus: c.isBonus });
  // Auto-complete bila semua slot wajib (termasuk bonus) penuh — perilaku uploadSlot lama.
  const slots = await slotsFor(c.j);
  let completed = false;
  if (L.slotProgress(slots).complete) {
    const { data: fin } = await sb().rpc("jsky_finish_order", { p_order: c.j.order_id, p_purge_days: C.PURGE_DAYS });
    if (fin?.ok) {
      completed = true;
      await audit(actor, "jsky_worker", "jsky_order_done", c.j.order_id, { queue_status: "running" }, { queue_status: "done", auto: true });
      side(runRouter({ label: "router" }), "router setelah selesai");
    }
  }
  return ok(completed ? "Foto terunggah! ✅ Order otomatis selesai (semua slot wajib penuh)." : "Foto terunggah!", { proof_id: row.id, completed });
}
// deleteSlot lama: hanya milik sendiri, sebelum reset Sky berikutnya, order belum Completed/refund.
async function proofDelete(w, p, actor) {
  const lock = workerCanAct(w);
  if (lock) return refuse(lock, 403);
  const id = Number(p.proof_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("proof_id tidak valid", 400);
  const { data: pr } = await sb().from("jsky_proofs").select("*").eq("id", id).maybeSingle();
  if (!pr || pr.deleted_at) return refuse("Foto tidak ditemukan", 404);
  if (pr.worker_id !== w.id) return refuse("Bukan milikmu.", 403);
  const st = await getSettings();
  if (!LG.canDeleteByTime(pr.uploaded_at, nowDate(), st.resetHour)) return refuse(`Sudah lewat reset (${String(st.resetHour).padStart(2, "0")}:00 WIB), tidak bisa hapus.`);
  const j = await loadJ(pr.order_id);
  // Hanya worker efektif (split_worker_id ?? worker_id) dan order masih berjalan.
  if (!j || effectiveWorkerId(j) !== w.id) return refuse("Order ini sudah tidak kamu pegang, slot tidak bisa dihapus.", 403);
  if (j.queue_status === "done") return refuse("Order sudah selesai, slot tidak bisa dihapus.");
  if (j.complaint === "refund") return refuse("Order sudah di-refund, slot tidak bisa dihapus.");
  if (j.queue_status !== "running") return refuse(`Order ${j.queue_status}, slot tidak bisa dihapus.`);
  // Cek ulang atomik (kunci baris order) — menutup race dengan selesai / split / refund.
  const { data: del, error: de } = await sb().rpc("jsky_proof_delete", { p_id: id, p_worker: w.id, p_since: skyDayStart(nowDate(), st.resetHour).toISOString(), p_at: nowIso() });
  if (de || !del?.ok) {
    const msg = { not_found: "Foto sudah dihapus.", not_owner: "Bukan milikmu.", not_holder: "Order ini sudah tidak kamu pegang, slot tidak bisa dihapus.", not_running: del?.status === "done" ? "Order sudah selesai, slot tidak bisa dihapus." : "Order tidak sedang berjalan, slot tidak bisa dihapus.", refunded: "Order sudah di-refund, slot tidak bisa dihapus.", too_late: `Sudah lewat reset (${String(st.resetHour).padStart(2, "0")}:00 WIB), tidak bisa hapus.` }[del?.code];
    return refuse(msg || "Gagal menghapus, muat ulang.", ["not_owner", "not_holder"].includes(del?.code) ? 403 : 409);
  }
  await removeFileIfUnused(pr.storage_path, "hapus file foto");
  payCache = null;
  // Slot punya foto tambahan → foto tambahan tertua naik jadi foto utama, slot tetap terisi.
  await audit(actor, "jsky_worker", "jsky_proof_delete", pr.order_id, { proof_id: id, service: pr.service, day: pr.day }, del.promoted ? { promoted_extra_id: del.promoted_extra_id ?? null, slot_kept: true } : null);
  return ok(del.promoted ? "Foto dihapus. Foto tambahan berikutnya jadi foto utama — slot tetap terisi." : "Slot dihapus.", { promoted: !!del.promoted });
}

// ── Foto tambahan untuk slot yang SUDAH terisi (bukan slot baru) ──
// Aturan sama dengan upload bukti: order running + dibayar, dipegang worker efektif, belum
// di-refund; boleh untuk slot hari sebelumnya (melengkapi screenshot yang terlupa). Hanya slot
// yang diisi worker itu sendiri. Maks L.JOKI_EXTRA_PHOTOS_MAX foto tambahan per slot.
const EXTRA_OFF_MSG = "Fitur foto tambahan belum aktif di server.";
async function extraContext(w, p) {
  const lock = workerCanAct(w);
  if (lock) return { error: refuse(lock, 403) };
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return { error };
  const order = await loadOrder(j.order_id);
  if (j.queue_status !== "running" || !order || !["paid", "fulfilling"].includes(order.status)) return { error: refuse(`Order sudah ${j.queue_status === "done" ? "selesai" : j.queue_status}, tidak bisa upload.`) };
  if (j.complaint === "refund") return { error: refuse("Order sudah di-refund, tidak bisa upload.") };
  const id = Number(p.proof_id);
  if (!Number.isInteger(id) || id <= 0) return { error: refuse("proof_id tidak valid", 400) };
  const { data: pr } = await sb().from("jsky_proofs").select("id, order_id, worker_id, service, day, is_bonus, deleted_at").eq("id", id).maybeSingle();
  if (!pr || pr.deleted_at || pr.order_id !== j.order_id) return { error: refuse("Slot belum terisi — upload foto utama dulu.", 404) };
  if (pr.worker_id !== w.id) return { error: refuse("Slot ini diisi worker lain — foto tambahan hanya untuk slot milikmu.", 403) };
  if (pr.day == null) return { error: refuse("Slot lama tanpa nomor hari tidak bisa ditambah foto.") };
  const ex = await extrasOf([pr.id]);
  if (!ex.ready) return { error: refuse(EXTRA_OFF_MSG, 503) };
  if (ex.rows.length >= L.JOKI_EXTRA_PHOTOS_MAX) return { error: refuse(extraLimitMessage(pr), 409) };
  return { j, pr, isBonus: !!pr.is_bonus };
}
const extraLimitMessage = (pr) => `Maksimal ${L.JOKI_EXTRA_PHOTOS_MAX} foto tambahan per slot (${pr.is_bonus ? "bonus " : ""}${pr.service} hari ${pr.day}).`;
async function proofExtraUploadUrl(w, p) {
  if (uploadRateLimited(w.id)) return refuse("Terlalu banyak permintaan unggah. Tunggu 1 menit lalu coba lagi.", 429);
  const c = await extraContext(w, p);
  if (c.error) return c.error;
  const path = L.proofPath(c.j.order_id, c.pr.service, c.pr.day, c.isBonus, crypto.randomUUID());
  const { data, error } = await bucket().createSignedUploadUrl(path);
  if (error || !data) return refuse(`Gagal membuat URL unggah: ${String(error?.message || "?").slice(0, 120)}`, 502);
  issueExtraPath(path, w.id, c.pr.id);
  return ok("upload_url", { path, signed_url: data.signedUrl, token: data.token, max_bytes: 5 * 1024 * 1024 });
}
async function proofExtraCommit(w, p, actor) {
  const c = await extraContext(w, p);
  if (c.error) return c.error;
  const path = String(p.path || "");
  if (!L.proofPathValid(path, c.j.order_id, c.pr.service, c.pr.day, c.isBonus)) return refuse("Path foto tidak valid", 400);
  // Hanya path yang dikeluarkan proof_extra_upload_url untuk worker + slot ini, dan belum
  // pernah dicatat. Path foto lain (foto utama, foto tambahan lain) ditolak TANPA menyentuh file.
  if (!extraPathIssued(path, w.id, c.pr.id)) return refuse("Sesi unggah tidak dikenal / kedaluwarsa — pilih foto lalu unggah lagi.", 400);
  if ((await pathRefs(path)).taken) return refuse(PATH_USED_MSG, 409);
  const dir = path.slice(0, path.lastIndexOf("/"));
  const file = path.slice(path.lastIndexOf("/") + 1);
  const { data: listed } = await bucket().list(dir, { search: file, limit: 5 });
  if (!(listed || []).some((f) => f.name === file)) return refuse("Foto belum terunggah — ulangi unggah.", 400);
  const [notes] = redactText(String(p.notes || "").slice(0, 200));
  const { data: ins, error } = await sb().rpc("jsky_proof_extra_insert", { p_proof: c.pr.id, p_worker: w.id, p_path: path, p_notes: notes || null, p_by: by(actor), p_uploaded_at: nowIso(), p_max: L.JOKI_EXTRA_PHOTOS_MAX });
  if (error || !ins?.ok) {
    // Jangan pernah menghapus file pada 'duplicate' / 'path_used' (file itu milik baris yang sah).
    if (!["duplicate", "path_used"].includes(ins?.code)) await removeFileIfUnused(path, "hapus foto tambahan ditolak");
    if (error) return isMissingRpcSignature(error) ? refuse(EXTRA_OFF_MSG, 503) : refuse(`Gagal menyimpan: ${String(error.message).slice(0, 120)}`);
    const msg = {
      slot_empty: "Slot sudah kosong (foto utama dihapus) — muat ulang.",
      extra_limit: extraLimitMessage(c.pr),
      duplicate: PATH_USED_MSG,
      path_used: PATH_USED_MSG,
      not_owner: "Slot ini diisi worker lain — foto tambahan hanya untuk slot milikmu.",
      refunded: "Order sudah di-refund, tidak bisa upload.",
      not_running: `Order sudah ${ins?.status === "done" ? "selesai" : ins?.status || "berubah"}, tidak bisa upload.`,
      not_holder: "Order ini sudah tidak kamu pegang.",
      worker_inactive: "Akun worker tidak aktif.",
      order_status: "Status order berubah, tidak bisa upload.",
    }[ins?.code];
    return refuse(msg || "Gagal menyimpan, muat ulang.", ["not_holder", "not_owner"].includes(ins?.code) ? 403 : 409);
  }
  issuedExtra.delete(path);
  await audit(actor, "jsky_worker", "jsky_proof_extra_upload", c.j.order_id, null, { extra_id: ins.id, proof_id: c.pr.id, service: c.pr.service, day: c.pr.day, bonus: c.isBonus, count: ins.count });
  // Sengaja TANPA auto-selesai / payCache: foto tambahan tidak mengubah slot maupun upah.
  return ok("Foto tambahan terunggah!", { extra_id: ins.id, proof_id: c.pr.id, count: ins.count });
}
// Hapus foto tambahan: aturan yang sama dengan foto utama (milik sendiri, masih memegang order,
// order berjalan, sebelum reset Sky berikutnya). Slot tidak berubah.
async function proofExtraDelete(w, p, actor) {
  const lock = workerCanAct(w);
  if (lock) return refuse(lock, 403);
  const id = Number(p.extra_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("extra_id tidak valid", 400);
  const st = await getSettings();
  const late = `Sudah lewat reset (${String(st.resetHour).padStart(2, "0")}:00 WIB), tidak bisa hapus.`;
  const { data: exRow, error: fe } = await sb().from("jsky_proof_extras").select("id, order_id, worker_id, uploaded_at, deleted_at").eq("id", id).maybeSingle();
  if (fe && isMissingTable(fe)) return refuse(EXTRA_OFF_MSG, 503);
  if (!exRow || exRow.deleted_at) return refuse("Foto tidak ditemukan", 404);
  if (exRow.worker_id !== w.id) return refuse("Bukan milikmu.", 403);
  if (!LG.canDeleteByTime(exRow.uploaded_at, nowDate(), st.resetHour)) return refuse(late);
  const { data: del, error: de } = await sb().rpc("jsky_proof_extra_delete", { p_id: id, p_worker: w.id, p_since: skyDayStart(nowDate(), st.resetHour).toISOString(), p_at: nowIso(), p_admin: false });
  if (de || !del?.ok) {
    const msg = { not_found: "Foto sudah dihapus.", not_owner: "Bukan milikmu.", not_holder: "Order ini sudah tidak kamu pegang, foto tidak bisa dihapus.", not_running: del?.status === "done" ? "Order sudah selesai, foto tidak bisa dihapus." : "Order tidak sedang berjalan, foto tidak bisa dihapus.", refunded: "Order sudah di-refund, foto tidak bisa dihapus.", too_late: late }[del?.code];
    return refuse(msg || "Gagal menghapus, muat ulang.", ["not_owner", "not_holder"].includes(del?.code) ? 403 : 409);
  }
  await removeFileIfUnused(del.storage_path, "hapus file foto tambahan");
  await audit(actor, "jsky_worker", "jsky_proof_extra_delete", del.order_id, { extra_id: id, proof_id: del.proof_id, service: del.service, day: del.day }, null);
  return ok("Foto tambahan dihapus.");
}
// markDone lama: worker efektif, status running, semua slot (termasuk bonus) terisi.
async function markDone(w, p, actor, source = "jsky_worker") {
  const lock = workerCanAct(w);
  if (lock) return refuse(lock, 403);
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return error;
  if (j.queue_status === "done") return ok("Order selesai!", { already: true });
  if (j.queue_status !== "running") return refuse(`Status ${j.queue_status} — tidak bisa diselesaikan.`);
  const prog = L.slotProgress(await slotsFor(j));
  if (prog.required > 0 && prog.done < prog.required) return refuse(`Belum bisa selesai — baru ${prog.done}/${prog.required} slot di-upload (termasuk bonus service). Upload semua slot dulu ya.`);
  const { data: fin, error: e2 } = await sb().rpc("jsky_finish_order", { p_order: j.order_id, p_purge_days: C.PURGE_DAYS });
  if (e2 || !fin?.ok) return refuse("Status berubah, muat ulang.");
  await audit(actor, source, "jsky_order_done", j.order_id, { queue_status: "running" }, { queue_status: "done" });
  side(runRouter({ label: "router" }), "router setelah selesai");
  return ok("Order selesai!");
}
// addWorkerNote lama: worker efektif, order Running/Pending. Catatan tampil di halaman pembeli.
async function setNote(w, p, actor) {
  const lock = workerCanAct(w);
  if (lock) return refuse(lock, 403);
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return error;
  if (!["running", "waiting"].includes(j.queue_status)) return refuse(`Order sudah ${j.queue_status}, catatan tidak bisa diubah lagi.`);
  const note = String(p.note ?? "").trim().slice(0, 300) || null;
  const { data: u } = await sb().from("jsky_orders").update({ worker_note: note }).eq("order_id", j.order_id).in("queue_status", ["running", "waiting"]).select("order_id").maybeSingle();
  if (!u) return refuse("Gagal menyimpan, coba lagi.");
  await audit(actor, "jsky_worker", "jsky_worker_note", j.order_id, { worker_note: j.worker_note }, { worker_note: note });
  return ok("Catatan tersimpan");
}
// setWorkerStatus lama: Running / Holiday saja.
async function setWorkStatus(w, p, actor, source = "jsky_worker") {
  const s = String(p.status || "").toLowerCase();
  if (!["running", "holiday"].includes(s)) return refuse("Status tidak valid. Pilih Running atau Libur.", 400);
  if (w.work_status === s) return ok(`${w.name}: status ${s === "running" ? "Running" : "Libur"}`, { unchanged: true });
  const { error } = await sb().from("jsky_workers").update({ work_status: s }).eq("id", w.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 120)}`);
  await audit(actor, source, "jsky_work_status", null, { worker: w.name, work_status: w.work_status }, { worker: w.name, work_status: s });
  if (s === "running") side(runRouter({ label: "router" }), "router setelah running");
  return ok(`${w.name}: status ${s === "running" ? "Running" : "Libur"}`);
}
// setJokiProductStatus lama: buka/tutup Candle Run / Other Service / In Rush.
const CAT_ID = { cr: "Candle Run", other: "Other", inrush: "In Rush" };
async function setCategoryOpen(w, p, actor, source = "jsky_worker") {
  const cat = String(p.category || "").toLowerCase();
  if (!L.CATEGORIES.includes(cat)) return refuse("Kategori tidak valid.", 400);
  const val = p.open === true || String(p.open) === "true" || String(p.status || "").toLowerCase() === "open";
  const col = L.OPEN_COL[cat];
  if (!!w[col] === val) return ok(`${w.name} ${CAT_ID[cat] || cat}: ${val ? "buka" : "tutup"}`, { unchanged: true });
  const { error } = await sb().from("jsky_workers").update({ [col]: val }).eq("id", w.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 120)}`);
  await audit(actor, source, "jsky_category_open", null, { worker: w.name, [col]: !!w[col] }, { worker: w.name, [col]: val });
  if (val) side(runRouter({ label: "router" }), "router setelah buka kategori");
  return ok(`${w.name} ${CAT_ID[cat] || cat}: ${val ? "buka" : "tutup"}`);
}

// ── Kredensial ("Lihat password") ──
async function revealFor(orderId, actor, role) {
  const { data: cred } = await sb().from("jsky_credentials").select("ciphertext, purged_at").eq("order_id", orderId).maybeSingle();
  if (!cred?.ciphertext) return refuse(cred?.purged_at ? "Kredensial sudah dihapus otomatis (7 hari setelah order selesai)." : "Kredensial tidak tersedia.", 404);
  if (!C.credConfigured(envOf())) return refuse("Kunci kredensial belum dipasang di VPS.", 503);
  // Catat DULU; gagal mencatat → tidak dibuka.
  const { error } = await sb().from("jsky_credential_access").insert({ order_id: orderId, user_id: by(actor), role, accessed_at: nowIso() });
  if (error) return refuse("Gagal mencatat akses — coba lagi.", 500);
  let c;
  try {
    c = C.decryptCred(cred.ciphertext, { orderId, env: envOf() });
  } catch {
    await logJokiError(role, "reveal_credentials", orderId, "dekripsi gagal");
    return refuse("Kredensial tidak bisa dibuka.", 500);
  }
  return ok("ok", { platform: c.platform, login: c.login, password: c.password });
}
async function workerReveal(w, p, actor) {
  const lock = workerCanAct(w);
  if (lock) return refuse(lock, 403);
  const { j, error } = await ownJ(w, p.order_id);
  if (error) return error;
  if (j.login_method !== "login") return refuse("Order ini Via Carry (tanpa login).", 400);
  if (j.queue_status !== "running") return refuse("Kredensial hanya untuk order yang sedang berjalan.", 403);
  return revealFor(j.order_id, actor, "worker");
}

// ── Riwayat / upah / rating worker ──
// Paginasi offset/limit ("Muat lagi") + cari nama/kode/ID lama/layanan (q).
async function workerHistory(w, p) {
  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 100);
  const offset = Math.max(0, Math.floor(Number(p.offset) || 0));
  const needle = String(p.q ?? "").trim().toLowerCase().slice(0, 80);
  const rows = (await heldOrders(w.id, ["done"], { splitOrigin: true })).sort((a, b) => String(b.completed_at || "").localeCompare(String(a.completed_at || "")));
  let list = rows;
  let meta = {};
  if (needle) {
    meta = await orderMeta(rows.map((j) => j.order_id));
    list = rows.filter((j) => [meta[j.order_id]?.order_code, j.legacy_record_id, j.customer_name, j.product_label].some((x) => String(x || "").toLowerCase().includes(needle)));
  }
  const page = list.slice(offset, offset + limit);
  if (!needle) meta = await orderMeta(page.map((j) => j.order_id));
  const prev = await prevCodes(page);
  const pay = await payrollModel();
  const paidMonths = new Set(L.payrollMonthly(w.name, pay).filter((m) => m.isPaid).map((m) => m.monthKey));
  return ok("history", {
    total: list.length,
    next_offset: offset + page.length < list.length ? offset + page.length : null,
    rows: page.map((j) => ({ order_id: j.order_id, order_code: meta[j.order_id]?.order_code || null, legacy_record_id: j.legacy_record_id || null, customer_name: j.customer_name, product_label: j.product_label, promo_gifts: j.promo_gifts || [], inrush: !!j.inrush, rating: j.rating ?? null, feedback: j.feedback || null, created_at: j.created_at, completed_at: j.completed_at, payroll_month: L.monthKeyWib(j.created_at), payroll_paid: paidMonths.has(L.monthKeyWib(j.created_at)), split_out: !!j.split_worker_id && j.split_worker_id !== w.id && j.worker_id === w.id, split_in: j.split_worker_id === w.id, is_reorder: !!j.reorder_of, reorder_code: j.reorder_of ? prev[j.reorder_of] || null : null })),
  });
}
async function workerRatings(w) {
  const rows = (await heldOrders(w.id, ["done"])).filter((j) => j.rating != null);
  const dist = [0, 0, 0, 0, 0];
  let sum = 0;
  for (const r of rows) {
    dist[r.rating - 1]++;
    sum += r.rating;
  }
  rows.sort((a, b) => String(b.rated_at || b.updated_at || "").localeCompare(String(a.rated_at || a.updated_at || "")));
  return ok("ratings", { summary: { count: rows.length, avg: rows.length ? Math.round((sum / rows.length) * 100) / 100 : null, dist }, recent: rows.slice(0, 100).map((r) => ({ order_id: r.order_id, product_label: r.product_label, rating: r.rating, feedback: r.feedback || null, rated_at: r.rated_at || null })) });
}

// ═══ PAYROLL (port getPayrollMonthlyJoki via logic.payrollMonthly) ═══
let payCache = null;
let payAt = 0;
/** Model data payroll dari DB (semua order Joki dibayar + bukti + finance), cache 20 dtk. */
export async function payrollModel(force = false) {
  if (!force && payCache && Date.now() - payAt < 20_000) return payCache;
  const workers = await loadWorkers();
  const names = nameMap(workers);
  const js = await pageAll(() => sb().from("jsky_orders").select("order_id, product_label, worker_id, split_worker_id, worker_cost_snap, rush_bonus_idr, complaint, refund_meta, created_at").order("order_id"));
  const paid = {};
  const ids = js.map((j) => j.order_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb().from("orders").select("id, paid_at").in("id", ids.slice(i, i + 200));
    for (const o of data || []) paid[o.id] = !!o.paid_at;
  }
  const proofs = await pageAll(() => sb().from("jsky_proofs").select("order_id, worker_id, service, is_bonus, legacy_url, storage_path, deleted_at").is("deleted_at", null).order("id"));
  const fin = await pageAll(() => sb().from("jsky_finance").select("id, worker_id, happened_at, kind, amount_idr, note").order("id"));
  payCache = {
    orders: js.map((j) => ({ ...j, paid: !!paid[j.order_id], worker_name: names[j.worker_id] || "", split_worker_name: j.split_worker_id ? names[j.split_worker_id] || "" : "", worker_cost_snap: j.worker_cost_snap == null ? null : Number(j.worker_cost_snap) })),
    proofs: proofs.map((p) => ({ ...p, worker_name: names[p.worker_id] || "" })),
    finance: fin.map((f) => ({ ...f, worker_name: names[f.worker_id] || "", amount_idr: Number(f.amount_idr) })),
    rates: await ratesMap(),
    others: await otherNames(),
  };
  payAt = Date.now();
  return payCache;
}
export async function computePayroll(worker, { force = false } = {}) {
  return L.payrollMonthly(worker.name, await payrollModel(force));
}

/** Rincian upah satu bulan untuk worker sendiri (port tampilan getWorkerData lama): per order + finance. */
// admin = true → catatan finance asli (nama worker utuh); worker → nama worker lain disamarkan.
async function workerPayrollDetail(w, p, { admin = false } = {}) {
  const month = String(p.month || "");
  if (!/^\d{4}-\d{2}$/.test(month)) return refuse("Bulan tidak valid", 400);
  const rows = [];
  const fin = [];
  const months = L.payrollMonthly(w.name, await payrollModel(), { rows, fin });
  const mine = rows.filter((r) => r.monthKey === month);
  const meta = await orderMeta(mine.map((r) => r.order_id));
  const js = {};
  for (let i = 0; i < mine.length; i += 200) {
    const { data } = await sb().from("jsky_orders").select("order_id, legacy_record_id, customer_name, completed_at, queue_status").in("order_id", mine.slice(i, i + 200).map((r) => r.order_id));
    for (const j of data || []) js[j.order_id] = j;
  }
  const allNames = admin ? [] : (await loadWorkers()).map((x) => x.name);
  return ok("payroll_detail", {
    month,
    summary: months.find((m) => m.monthKey === month) || null,
    orders: mine.map((r) => ({ order_id: r.order_id, order_code: meta[r.order_id]?.order_code || null, legacy_record_id: js[r.order_id]?.legacy_record_id || null, customer_name: js[r.order_id]?.customer_name || null, product_label: r.product_label, queue_status: js[r.order_id]?.queue_status || null, share_idr: r.share, rush_idr: r.rush, split: r.split })),
    finance: fin.filter((f) => f.monthKey === month).map((f) => ({ kind: f.kind, amount_idr: Math.abs(f.amount_idr), note: admin ? f.note : L.financeNoteForWorker(f.note, w.name, allNames), happened_at: f.happened_at })),
  });
}

// ═══ WORKER ACTIONS ═════════════════════════════════════════
export const JOKI_WORKER_ACTIONS = {
  // baca
  me: (w) => workerMe(w),
  my_queue: (w) => workerQueue(w),
  order_detail: (w, p) => workerOrderDetail(w, p),
  my_history: (w, p) => workerHistory(w, p),
  my_payroll: async (w) => ok("payroll", { months: await computePayroll(w) }),
  my_payroll_detail: (w, p) => workerPayrollDetail(w, p),
  my_ratings: (w) => workerRatings(w),
  // tulis
  proof_upload_url: (w, p, a) => proofUploadUrl(w, p, a),
  proof_commit: (w, p, a) => proofCommit(w, p, a),
  proof_delete: (w, p, a) => proofDelete(w, p, a),
  proof_extra_upload_url: (w, p) => proofExtraUploadUrl(w, p),
  proof_extra_commit: (w, p, a) => proofExtraCommit(w, p, a),
  proof_extra_delete: (w, p, a) => proofExtraDelete(w, p, a),
  mark_done: (w, p, a) => markDone(w, p, a),
  set_note: (w, p, a) => setNote(w, p, a),
  set_status: (w, p, a) => setWorkStatus(w, p, a),
  set_category_open: (w, p, a) => setCategoryOpen(w, p, a),
  reveal_credentials: (w, p, a) => workerReveal(w, p, a),
};
export const JOKI_WORKER_READ_ACTIONS = new Set(["me", "my_queue", "order_detail", "my_history", "my_payroll", "my_payroll_detail", "my_ratings"]);

// ═══ ADMIN ══════════════════════════════════════════════════
async function loadOJ(orderId) {
  const j = await loadJ(orderId);
  if (!j) return { error: refuse("Order tidak ditemukan", 404) };
  const order = await loadOrder(orderId);
  if (!order) return { error: refuse("Order tidak ditemukan", 404) };
  return { j, order };
}

// Mark paid (PayPal/Wise/manual) lewat mekanisme orders yang ada (confirm_paid), lalu router.
async function markOrderPaid(p, actor) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  if (j.legacy_record_id) return refuse("Order lama (migrasi) — status mengikuti sistem lama.");
  if (["paid", "fulfilling", "done"].includes(order.status)) return ok(`Sudah dibayar (status: ${order.status})`);
  const { ORDER_ACTIONS } = await orderActions();
  const r = await ORDER_ACTIONS.confirm_paid(order.id, null, actor);
  if (!r?.ok) return refuse(r?.message || "Gagal menandai bayar");
  await audit(actor, "jsky_admin", "jsky_mark_paid_order", order.id, { status: order.status }, { status: "paid" });
  await runRouter({ label: "router:mark_paid" });
  return ok("Ditandai sudah bayar", { status: "paid" });
}

// reassignWorker lama: target harus aktif & buka produk ini (CR/Other); [EX:] dicatat.
async function reassign(p, actor) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  const nw = await loadWorker(p.worker_id);
  if (!nw) return refuse("Worker tidak ditemukan", 404);
  if (j.worker_id === nw.id) return refuse("Sudah dipegang worker ini.");
  if (!["waiting", "running"].includes(j.queue_status)) return refuse(`Status ${j.queue_status} — tidak bisa dipindah.`);
  if (j.split_worker_id) return refuse("Order sudah di-split — tidak bisa reassign (upah dihitung dari Worker asli).");
  if (!order.paid_at) return refuse("Order belum dibayar.");
  const workers = await loadWorkers();
  if (!L.openWorkers(workers, j.product_label, false).some((w) => w.id === nw.id)) return refuse(`${nw.name} tidak membuka produk ini.`);
  const old = j.worker_id ? workers.find((w) => w.id === j.worker_id) : null;
  const ex = Array.isArray(j.ex_workers) ? [...j.ex_workers] : [];
  if (old && !ex.includes(old.name)) ex.push(old.name);
  const patch = { worker_id: nw.id, ex_workers: ex, worker_tg_chat_id: null, worker_tg_message_id: null };
  if (j.queue_status === "waiting") {
    patch.queue_status = "running";
    patch.assigned_at = nowIso();
  }
  if (j.worker_cost_snap == null) {
    const st = await getSettings();
    patch.worker_cost_snap = L.costSnapshot({ mode: st.rateMode, pct: st.workerPct, label: j.product_label, rates: await ratesMap(), baseIdr: itemsBase(j) || Number(order.subtotal_idr || 0), rushBonus: Number(j.rush_bonus_idr) || 0 });
    patch.rates_version = L.ratesVersion(nowDate());
  }
  let q = sb().from("jsky_orders").update(patch).eq("order_id", j.order_id).eq("queue_status", j.queue_status).is("split_worker_id", null);
  q = j.worker_id ? q.eq("worker_id", j.worker_id) : q.is("worker_id", null);
  const { data: upd } = await q.select("*").maybeSingle();
  if (!upd) return refuse("Order berubah, muat ulang.");
  await sb().from("orders").update({ status: "fulfilling", fulfilling_at: nowIso() }).eq("id", j.order_id).eq("status", "paid");
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_reassign", j.order_id, { worker: old?.name || null }, { worker: nw.name });
  await deleteNotif(j);
  await side(notifyAssigned(nw, order, upd, "new"), "notif worker baru");
  return ok(`Dipindah ke ${nw.name}`);
}

// splitOrderJoki lama: worker baru = SplitTo, Deduction worker lama + Bonus worker baru (sisa slot).
async function split(p, actor) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  const nw = await loadWorker(p.worker_id);
  if (!nw) return refuse("Worker tidak ditemukan", 404);
  const workers = await loadWorkers();
  if (!L.openWorkers(workers, j.product_label, false).some((w) => w.id === nw.id)) return refuse(`${nw.name} tidak membuka produk ini.`);
  const slots = await slotsFor(j);
  const rate = j.worker_cost_snap != null ? Number(j.worker_cost_snap) : LG.calcProductRate(j.product_label, await ratesMap());
  const plan = L.splitPlan({ j, slots, rate, newWorkerId: nw.id });
  if (!plan.ok) return refuse(plan.reason);
  const old = workers.find((w) => w.id === j.worker_id);
  const code = order.order_code;
  const { data, error: e2 } = await sb().rpc("jsky_handover", {
    p_order: j.order_id, p_mode: "split", p_from: j.worker_id, p_to: nw.id, p_amount: plan.amount,
    p_note_out: `Split out ${plan.remaining}/${plan.total} slot (${code}) → ${nw.name}`,
    p_note_in: `Split in ${plan.remaining}/${plan.total} slot (${code}) ← ${old?.name || "?"}`,
    p_history: [{ mode: "split", from: old?.name || null, to: nw.name, done: plan.done, total: plan.total, amount: plan.amount, at: nowIso() }],
    p_by: by(actor),
  });
  if (e2 || !data?.ok) return refuse(data?.code === "stale" ? "Order berubah, muat ulang." : `Gagal: ${data?.code || String(e2?.message || "").slice(0, 120)}`);
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_split", j.order_id, { worker: old?.name }, { split_to: nw.name, remaining: plan.remaining, total: plan.total, deduction: plan.amount });
  await deleteNotif(j);
  const fresh = await loadJ(j.order_id);
  await side(notifyAssigned(nw, order, fresh || j, "split", plan), "notif split");
  return ok(`Split: ${nw.name} mengambil ${plan.remaining}/${plan.total} slot. Potongan ${old?.name || "-"} Rp ${plan.amount.toLocaleString("id-ID")}`);
}

/** _restoreVoucherFromOrder lama: kurangi used_count voucher (tidak minus) untuk order dibayar yang dibatalkan. */
async function restoreVoucher(order, orderId, actor) {
  const code = order.voucher_code;
  if (!code || !order.paid_at || !(Number(order.voucher_discount_idr || 0) > 0)) return;
  const { data, error } = await sb().rpc("decrement_voucher_usage", { p_code: code });
  if (error) return logJokiError("admin", "voucher_restore", orderId, error.message);
  // Jatah per pembeli (markVoucherUsed saat checkout) ikut dilepas — pola expirer.js: hanya baris
  // milik order ini (used_order_id), supaya pembeli bisa memakai kodenya lagi.
  let released = false;
  if (order.user_id) {
    const { data: rel, error: e2 } = await sb().from("vouchers_claimed").update({ used_at: null, used_order_id: null }).eq("user_id", order.user_id).eq("voucher_code", code).eq("used_order_id", order.id).select("voucher_code");
    if (e2) await logJokiError("admin", "voucher_claim_release", orderId, e2.message);
    else released = (rel || []).length > 0;
  }
  await audit(actor, "jsky_admin", "jsky_voucher_restore", orderId, null, { voucher: code, used_count: data ?? null, claim_released: released });
}

// Refund penuh (adminForceRefund / approveRefund / cancel order paid). Uang lewat refund_do
// (refund_order: potongan 0,7%, wallet/manual). Wise ditolak; PayPal bisa (owner 17/12/2026):
// harga dasar, fee PayPal tidak kembali, tanpa potongan — manual = USD dasar lewat PayPal.
async function refundFull(p, actor, { action = "jsky_refund_full", requireRequest = false } = {}) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  if (j.legacy_record_id) return refuse("Order lama (migrasi) — refund di sistem lama.");
  if (requireRequest && j.complaint !== "refund_request") return refuse("Tidak ada permintaan refund di order ini.");
  const slots = await slotsFor(j);
  const why = L.fullRefundBlock({ order, j, slots });
  if (why) return refuse(why);
  const methodWhy = L.refundMethodBlock(order);
  if (methodWhy) return refuse(`${methodWhy}.`);
  const mode = String(p.mode || "");
  if (!["wallet", "manual"].includes(mode)) return refuse("Pilih mode refund (wallet/manual).", 400);
  if (mode === "wallet" && !order.user_id) return refuse("Order tamu (tanpa akun), pakai mode manual.", 400);
  // PayPal manual butuh USD dasar tercatat — cek sebelum antrean dikunci/dibatalkan.
  const payWhy = L.refundModeBlock(order, mode);
  if (payWhy) return refuse(`${payWhy}.`);
  // Cek "belum ada foto" + ubah status dalam SATU transaksi (FOR UPDATE) — menutup race dengan
  // upload bukti yang masuk di antara cek di atas dan langkah ini (migrasi 2026121506).
  const { data: lock, error: lockErr } = await sb().rpc("jsky_refund_lock", { p_order: j.order_id, p_expect: j.queue_status });
  if (lockErr || !lock?.ok) {
    if (lock?.code === "started") return refuse(`Tidak bisa refund — worker sudah mulai (${lock.count} slot selesai).`);
    if (lock?.code === "already") return refuse("Sudah di-refund.");
    return refuse("Status berubah, muat ulang.");
  }
  const prevStatus = order.status;
  // refund_do umum hanya untuk order DONE/gagal → order yang dibatalkan sebelum dikerjakan = gagal.
  const needFlip = ["paid", "fulfilling"].includes(prevStatus);
  // flipped = status order BENAR-BENAR sudah diubah ke failed oleh langkah ini (bukan sekadar perlu).
  // Bila flip gagal (status berubah di tengah jalan), tidak ada yang perlu dikembalikan di orders.
  let flipped = false;
  let r = null;
  let thrown = null;
  try {
    if (needFlip) {
      const { data: f } = await sb().from("orders").update({ status: "failed" }).eq("id", order.id).eq("status", prevStatus).select("id").maybeSingle();
      if (!f) throw new Error("status order berubah");
      flipped = true;
    }
    const { refundDoCore } = await orderActions();
    r = await refundDoCore(order.id, mode, actor);
  } catch (e) {
    thrown = e;
  }
  if (!r?.ok) {
    // Uang sudah pindah walau respons gagal/melempar? (refund_order atomik → refunded_at terisi) → anggap sukses.
    const { data: chk } = await sb().from("orders").select("refunded_at, status").eq("id", order.id).maybeSingle();
    if (!chk?.refunded_at) {
      // Kembalikan ke kondisi semula dengan guard nilai sementara, supaya refund bisa dicoba ulang.
      const rev1 = flipped ? await sb().from("orders").update({ status: prevStatus }).eq("id", order.id).eq("status", "failed").is("refunded_at", null).select("id").maybeSingle() : { data: true };
      const rev2 = await sb().from("jsky_orders").update({ queue_status: j.queue_status, complaint: j.complaint }).eq("order_id", j.order_id).eq("queue_status", "cancelled").eq("complaint", "refund").select("order_id").maybeSingle();
      const reverted = !!rev1?.data && !!rev2?.data;
      const why = String(thrown?.message || r?.message || "Refund gagal").slice(0, 200);
      await logJokiError("admin", action, order.id, why);
      await audit(actor, "jsky_admin", `${action}_failed`, j.order_id, { status: prevStatus, queue_status: j.queue_status }, { reverted, error: why });
      // Flip gagal = status order sudah berubah oleh proses lain SEBELUM uang dipindah: bukan
      // "status tidak bisa dikembalikan" — cukup minta admin muat ulang & cek status terbaru.
      const flipLost = needFlip && !flipped;
      const tail = flipLost
        ? (reverted ? "Status order berubah di tengah proses (uang belum dipindah). Muat ulang lalu cek status terbaru sebelum mencoba lagi." : "Status order berubah di tengah proses (uang belum dipindah) dan antrean Joki tidak bisa dikembalikan otomatis — cek order ini.")
        : reverted ? "Status dikembalikan — refund bisa dicoba lagi." : "Status TIDAK bisa dikembalikan otomatis — cek order ini.";
      await side(alertOwner(`⚠️ <b>Refund Joki gagal</b>\nOrder <code>${N.esc(order.order_code)}</code>: ${N.esc(why)}\n${tail}`, { title: "Refund Joki gagal", orderCode: order.order_code }), "alert refund gagal");
      if (flipLost) return refuse(`Status order berubah, muat ulang lalu cek lagi${reverted ? "" : " (antrean Joki belum kembali — cek order)"}.`, 409);
      return refuse(`${why}${reverted ? " — status dikembalikan, silakan coba lagi." : " — cek order (status belum kembali)."}`, thrown ? 500 : 409);
    }
    r = { ok: true, data: { recovered: true } };
  }
  // Voucher dipakai saat order dibayar → dikembalikan (port _restoreVoucherFromOrder lama).
  await restoreVoucher(order, j.order_id, actor);
  await sb().from("jsky_credentials").update({ purge_after: C.purgeAfter(nowDate()) }).eq("order_id", j.order_id).is("purged_at", null);
  payCache = null;
  await audit(actor, "jsky_admin", action, j.order_id, { queue_status: j.queue_status, complaint: j.complaint, status: prevStatus }, { queue_status: "cancelled", complaint: "refund", mode });
  await deleteNotif(j);
  const holder = effectiveWorkerId(j) ? await loadWorker(effectiveWorkerId(j)) : null;
  if (holder?.tg_chat_id) await side(NT().sendJoki(holder.tg_chat_id, NT().buildCancelMessage(order.order_code), { env: envOf() }), "notif batal");
  if (r.data?.refund_usd != null) return ok(`Refund penuh — kirim balik lewat PayPal: $${Number(r.data.refund_usd).toFixed(2)}`, r.data);
  return ok(`Refund penuh: Rp ${Number(order.total_idr || 0).toLocaleString("id-ID")}`, r.data);
}
async function refundReject(p, actor) {
  const j = await loadJ(p.order_id);
  if (!j) return refuse("Order tidak ditemukan", 404);
  if (j.complaint !== "refund_request") return refuse("Tidak ada permintaan refund di order ini.");
  const note = String(p.note ?? "").trim().slice(0, 200) || null;
  const meta = { ...(j.refund_meta || {}), rejected_at: nowIso(), reject_note: note };
  const { data: u } = await sb().from("jsky_orders").update({ complaint: "refund_rejected", refund_meta: meta }).eq("order_id", j.order_id).eq("complaint", "refund_request").select("order_id").maybeSingle();
  if (!u) return refuse("Data berubah — muat ulang.");
  await audit(actor, "jsky_admin", "jsky_refund_reject", j.order_id, { complaint: "refund_request" }, { complaint: "refund_rejected", note });
  side(runRouter({ label: "router" }), "router setelah tolak refund");
  return ok(`Refund ditolak`);
}
// cancelOrder lama: Waiting Payment → batal; Pending (dibayar, belum ada worker) → batal + refund.
async function cancelOrder(p, actor) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  if (j.queue_status === "cancelled") return refuse("Sudah dibatalkan.");
  if (["pending_payment", "expired"].includes(order.status)) {
    if (order.status === "pending_payment") {
      const { ORDER_ACTIONS } = await orderActions();
      const r = await ORDER_ACTIONS.cancel_pending(order.id, null, actor);
      if (!r?.ok) return refuse(r?.message || "Gagal membatalkan");
    }
    await sb().from("jsky_orders").update({ queue_status: "cancelled" }).eq("order_id", j.order_id).neq("queue_status", "cancelled");
    await sb().from("jsky_credentials").update({ purge_after: C.purgeAfter(nowDate()) }).eq("order_id", j.order_id).is("purged_at", null);
    await audit(actor, "jsky_admin", "jsky_cancel", j.order_id, { queue_status: j.queue_status, status: order.status }, { queue_status: "cancelled" });
    return ok("Dibatalkan.");
  }
  if (j.queue_status !== "waiting") return refuse("Tidak bisa dibatalkan — order sudah dikerjakan worker. Pakai Refund (bila belum ada slot).");
  return refundFull(p, actor, { action: "jsky_cancel" });
}

// adminEditOrder lama + edit terbatas lain (bukan harga/worker). Kredensial diganti → dienkripsi ulang.
async function editOrder(p, actor) {
  const { j, error } = await loadOJ(p.order_id);
  if (error) return error;
  if (!["running", "waiting"].includes(j.queue_status)) return refuse("Hanya order Running/Pending yang bisa diubah.");
  const patch = {};
  if (p.customer_name !== undefined) patch.customer_name = String(p.customer_name || "").trim().slice(0, 100) || null;
  if (p.customer_note !== undefined) patch.customer_note = redactText(String(p.customer_note || "").slice(0, 200))[0] || null;
  if (p.worker_note !== undefined) patch.worker_note = String(p.worker_note || "").slice(0, 300) || null;
  if (p.schedule !== undefined) {
    const s = String(p.schedule).toLowerCase();
    if (!["before", "after"].includes(s)) return refuse("Jadwal harus before/after.", 400);
    patch.schedule = s;
  }
  if (p.friend_code !== undefined) {
    if (j.login_method !== "gandeng") return refuse("Isian tidak berlaku untuk metode login ini.", 400);
    patch.friend_code = String(p.friend_code || "").trim().slice(0, 200) || null;
  }
  if (p.login_platform !== undefined) {
    if (j.login_method !== "login") return refuse("Isian tidak berlaku untuk metode login ini.", 400);
    patch.login_platform = String(p.login_platform || "").trim().slice(0, 30) || null;
  }
  const credChange = p.cred_login !== undefined || p.cred_password !== undefined || (p.login_platform !== undefined && j.login_method === "login");
  let newCipher = null;
  if (credChange && (p.cred_login !== undefined || p.cred_password !== undefined)) {
    if (j.login_method !== "login") return refuse("Isian tidak berlaku untuk metode login ini.", 400);
    if (!C.credConfigured(envOf())) return refuse("Kunci kredensial belum dipasang di VPS.", 503);
    let cur = { platform: patch.login_platform ?? j.login_platform ?? "", login: "", password: "" };
    const { data: cred } = await sb().from("jsky_credentials").select("ciphertext").eq("order_id", j.order_id).maybeSingle();
    if (cred?.ciphertext) {
      // Membuka kredensial lama untuk diedit = akses → dicatat dulu. 'owner_edit' hanya bila email
      // akun (dicek ulang dari Auth) ∈ OWNER_EMAILS; admin lain → 'admin_edit' (pola adminReveal).
      const ownerCheck = D.isOwner || (await import("../owner-report.js")).isOwner;
      const editRole = (await ownerCheck(actor, { env: envOf() }).catch(() => false)) ? "owner_edit" : "admin_edit";
      const { error: le } = await sb().from("jsky_credential_access").insert({ order_id: j.order_id, user_id: by(actor), role: editRole, accessed_at: nowIso() });
      if (le) return refuse("Gagal mencatat akses — coba lagi.", 500);
      try {
        cur = { ...C.decryptCred(cred.ciphertext, { orderId: j.order_id, env: envOf() }), platform: patch.login_platform ?? j.login_platform ?? "" };
      } catch {
        return refuse("Kredensial lama tidak bisa dibuka.", 500);
      }
    }
    if (p.cred_login !== undefined) cur.login = String(p.cred_login || "");
    if (p.cred_password !== undefined) cur.password = String(p.cred_password || "");
    newCipher = C.encryptCred({ ...cur, oid: j.order_id }, null, envOf());
  }
  if (!Object.keys(patch).length && !newCipher) return refuse("Tidak ada perubahan", 400);
  if (Object.keys(patch).length) {
    const { data: u } = await sb().from("jsky_orders").update(patch).eq("order_id", j.order_id).in("queue_status", ["running", "waiting"]).select("order_id").maybeSingle();
    if (!u) return refuse("Order berubah, muat ulang.");
  }
  if (newCipher) {
    const { error: ce } = await sb().from("jsky_credentials").upsert({ order_id: j.order_id, ciphertext: newCipher, purge_after: null, purged_at: null });
    if (ce) return refuse(`Gagal menyimpan kredensial: ${String(ce.message).slice(0, 120)}`);
  }
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, j[k] ?? null]));
  await audit(actor, "jsky_admin", "jsky_edit", j.order_id, before, { ...patch, ...(newCipher ? { credentials: "(diganti)" } : {}) });
  return ok("Order diperbarui.");
}

// ── Worker (adminAddWorker / adminEditWorker / status / whitelist) ──
const normEmail = (e) => String(e || "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const boolOf = (v) => v === true || String(v) === "true";
async function emailTaken(email, exceptWorkerId = null) {
  const { data: j } = await sb().from("jsky_worker_whitelist").select("worker_id").eq("email", email).maybeSingle();
  if (j && j.worker_id !== exceptWorkerId) return "Email sudah dipakai worker Joki lain.";
  // Satu akun Google = worker Heart ATAU Joki (tabel heart_* hanya dibaca).
  const { data: h, error } = await sb().from("heart_worker_whitelist").select("email").eq("email", email).maybeSingle();
  if (!error && h) return "Email ini sudah terdaftar sebagai worker Heart — satu akun hanya untuk satu layanan.";
  return null;
}
async function workerCreate(p, actor) {
  const name = String(p.name || "").trim().slice(0, 50);
  if (!name || name.length < 2) return refuse("Nama minimal 2 huruf.", 400);
  if (/\s/.test(name)) return refuse("Nama hanya boleh 1 kata (tanpa spasi).", 400);
  const all = await loadWorkers();
  const dup = all.find((w) => w.name.toLowerCase() === name.toLowerCase());
  if (dup) return refuse(dup.status === "resigned" ? `Nama '${name}' di-blacklist (worker resigned). Pakai nama lain.` : `Worker '${name}' sudah ada.`);
  const email = p.email ? normEmail(p.email) : "";
  if (email) {
    if (!EMAIL_RE.test(email)) return refuse("Email Google tidak valid", 400);
    const t = await emailTaken(email);
    if (t) return refuse(t);
  }
  const ws = String(p.work_status || "running").toLowerCase();
  const row = {
    name, email: email || null, status: "active", work_status: ws === "holiday" ? "holiday" : "running",
    tg_chat_id: p.tg_chat_id ? String(p.tg_chat_id).trim().slice(0, 50) : null,
    wa_group_url: p.wa_group_url ? String(p.wa_group_url).trim().slice(0, 300) : null,
    open_cr: p.open_cr === undefined ? true : boolOf(p.open_cr),
    open_other: p.open_other === undefined ? true : boolOf(p.open_other),
    open_inrush: boolOf(p.open_inrush), // opt-in (lama: admin harus menyalakan In Rush)
    sort_order: (all.reduce((m, w) => Math.max(m, Number(w.sort_order) || 0), 0) || 0) + 10,
  };
  const { data: w, error } = await sb().from("jsky_workers").insert(row).select("*").single();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (email) {
    const { error: e2 } = await sb().from("jsky_worker_whitelist").insert({ email, worker_id: w.id, created_by: by(actor) });
    if (e2) {
      await sb().from("jsky_workers").delete().eq("id", w.id);
      return refuse(`Email gagal di-whitelist: ${String(e2.message).slice(0, 120)}`);
    }
  }
  await audit(actor, "jsky_admin", "jsky_worker_create", null, null, { worker: name, email: email || null });
  return ok(`Worker '${name}' ditambahkan.${email ? ` Login Google dengan ${email} untuk masuk panel.` : ""}`, { worker_id: w.id });
}
const WORKER_EDITABLE = ["tg_chat_id", "wa_group_url", "open_cr", "open_other", "open_inrush", "sort_order", "work_status"];
async function workerUpdate(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const patch = {};
  for (const k of WORKER_EDITABLE) {
    if (p[k] === undefined) continue;
    if (k.startsWith("open_")) patch[k] = boolOf(p[k]);
    else if (k === "sort_order") patch[k] = Math.round(Number(p[k]) || 0);
    else if (k === "work_status") {
      const s = String(p[k]).toLowerCase();
      if (!["running", "holiday"].includes(s)) return refuse("Status tidak valid.", 400);
      patch[k] = s;
    } else patch[k] = String(p[k] ?? "").trim().slice(0, k === "wa_group_url" ? 300 : 50) || null;
  }
  if (!Object.keys(patch).length) return refuse("Tidak ada perubahan.", 400);
  const { error } = await sb().from("jsky_workers").update(patch).eq("id", w.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "jsky_admin", "jsky_worker_update", null, { worker: w.name, ...Object.fromEntries(Object.keys(patch).map((k) => [k, w[k]])) }, { worker: w.name, ...patch });
  if (patch.open_cr || patch.open_other || patch.open_inrush || patch.work_status === "running") side(runRouter({ label: "router" }), "router setelah ubah worker");
  return ok(`${w.name} diperbarui: ${Object.keys(patch).join(", ")}`);
}
async function adminAsWorker(fn, p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  return fn(w, p, actor, "jsky_admin");
}
async function workerDisable(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const held = await heldOrders(w.id, L.ACTIVE_QUEUE);
  if (held.length) return refuse(`Tidak bisa dinonaktifkan: masih ada ${held.length} order aktif. Pindahkan (reassign) dulu.`);
  const { data: u } = await sb().from("jsky_workers").update({ status: "disabled" }).eq("id", w.id).eq("status", "active").select("id").maybeSingle();
  if (!u) return refuse(`Status ${w.status} — tidak bisa dinonaktifkan.`);
  await audit(actor, "jsky_admin", "jsky_worker_disable", null, { worker: w.name, status: w.status }, { status: "disabled" });
  return ok(`${w.name} dinonaktifkan.`);
}
async function workerEnable(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const { data: u } = await sb().from("jsky_workers").update({ status: "active" }).eq("id", w.id).eq("status", "disabled").select("id").maybeSingle();
  if (!u) return refuse(`Status ${w.status} — hanya worker nonaktif yang bisa diaktifkan.`);
  await audit(actor, "jsky_admin", "jsky_worker_enable", null, { worker: w.name, status: "disabled" }, { status: "active" });
  return ok(`${w.name} aktif lagi.`);
}
// adminDeleteWorker lama: hanya bila tidak ada order aktif; data historis membuat hapus ditolak (FK).
async function workerDelete(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (String(p.confirm_name || "").trim() !== w.name) return refuse("Ketik nama worker persis untuk konfirmasi.", 400);
  const held = await heldOrders(w.id, L.ACTIVE_QUEUE);
  if (held.length) return refuse(`Tidak bisa dihapus: masih ada ${held.length} order aktif. Pindahkan (reassign) dulu.`);
  const { count } = await sb().from("jsky_orders").select("order_id", { count: "exact", head: true }).eq("worker_id", w.id);
  const { count: c2 } = await sb().from("jsky_proofs").select("id", { count: "exact", head: true }).eq("worker_id", w.id);
  const { count: c3 } = await sb().from("jsky_finance").select("id", { count: "exact", head: true }).eq("worker_id", w.id);
  if ((count || 0) + (c2 || 0) + (c3 || 0) > 0) return refuse("Worker punya riwayat order/foto/finance — tidak bisa dihapus permanen. Pakai Nonaktifkan atau Resign.");
  await sb().from("jsky_worker_whitelist").delete().eq("worker_id", w.id);
  const { error } = await sb().from("jsky_workers").delete().eq("id", w.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (w.user_id) await dropWorkerRole(w.user_id);
  await audit(actor, "jsky_admin", "jsky_worker_delete", null, { worker: w.name }, null);
  return ok(`Worker '${w.name}' dihapus.`);
}
/** Cabut role worker hanya bila akun tidak juga worker Heart. */
async function dropWorkerRole(userId) {
  const { data: h, error } = await sb().from("heart_workers").select("id").eq("user_id", userId).maybeSingle();
  if (!error && h) return;
  await sb().from("user_roles").delete().eq("user_id", userId).eq("role", "worker");
}
// Pasang/ganti/cabut email Google login worker (pola heart whitelistSet).
async function whitelistSet(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (w.status !== "active") return refuse("Hanya worker aktif yang bisa diberi akses login.");
  const email = normEmail(p.email);
  const { data: cur } = await sb().from("jsky_worker_whitelist").select("email, claimed_user_id").eq("worker_id", w.id).maybeSingle();
  if (!email) {
    if (!cur) return refuse("Belum ada email login.", 400);
    await sb().from("jsky_worker_whitelist").delete().eq("worker_id", w.id);
    if (w.user_id) {
      await dropWorkerRole(w.user_id);
      await sb().from("jsky_workers").update({ user_id: null }).eq("id", w.id);
    }
    await audit(actor, "jsky_admin", "jsky_whitelist_set", null, { worker: w.name, email: cur.email }, { worker: w.name, email: null });
    return ok(`Akses login ${w.name} dicabut.`);
  }
  if (!EMAIL_RE.test(email)) return refuse("Email Google tidak valid", 400);
  if (cur?.email === email) return ok("Tidak ada perubahan");
  const t = await emailTaken(email, w.id);
  if (t) return refuse(t);
  if (cur) {
    await sb().from("jsky_worker_whitelist").delete().eq("worker_id", w.id);
    if (w.user_id) {
      await dropWorkerRole(w.user_id);
      await sb().from("jsky_workers").update({ user_id: null }).eq("id", w.id);
    }
  }
  const { error } = await sb().from("jsky_worker_whitelist").insert({ email, worker_id: w.id, created_by: by(actor) });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await sb().from("jsky_workers").update({ email }).eq("id", w.id);
  await audit(actor, "jsky_admin", "jsky_whitelist_set", null, { worker: w.name, email: cur?.email || null }, { worker: w.name, email });
  return ok(`${w.name} bisa login panel worker Joki dengan ${email}.`);
}

// ── Resign 3 langkah (start → migrate → finalize) ──
async function resignStart(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (w.status === "resigning") return refuse(`${w.name} sudah dalam proses resign.`);
  const { data: u } = await sb().from("jsky_workers").update({ status: "resigning" }).eq("id", w.id).eq("status", "active").select("id").maybeSingle();
  if (!u) return refuse(`${w.name} tidak Active (status: ${w.status}).`);
  await audit(actor, "jsky_admin", "jsky_resign_start", null, { worker: w.name, status: w.status }, { status: "resigning" });
  return ok(`${w.name} → Resigning. Worker langsung beku.`);
}
async function resignCancel(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const { data: u } = await sb().from("jsky_workers").update({ status: "active" }).eq("id", w.id).eq("status", "resigning").select("id").maybeSingle();
  if (!u) return refuse("Worker bukan dalam proses resign.");
  await audit(actor, "jsky_admin", "jsky_resign_cancel", null, { worker: w.name, status: "resigning" }, { status: "active" });
  return ok(`${w.name} resign dibatalkan.`);
}
async function resignPreview(p) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const held = await heldOrders(w.id, L.ACTIVE_QUEUE);
  const meta = await orderMeta(held.map((j) => j.order_id));
  const groups = { cr: [], other: [], inrush: [] };
  for (const j of held) groups[L.orderCategory(j)].push({ order_id: j.order_id, order_code: meta[j.order_id]?.order_code || null, customer_name: j.customer_name, product_label: j.product_label, as_split: j.split_worker_id === w.id });
  const others = (await loadWorkers()).filter((x) => x.id !== w.id && L.workerActive(x));
  const targets = { cr: others.filter((x) => x.open_cr).map((x) => ({ id: x.id, name: x.name })), other: others.filter((x) => x.open_other).map((x) => ({ id: x.id, name: x.name })), inrush: others.filter((x) => x.open_inrush).map((x) => ({ id: x.id, name: x.name })) };
  const label = { cr: "Candle Run", other: "Other Service", inrush: "In Rush Service" };
  const blockers = Object.keys(groups).filter((k) => groups[k].length && !targets[k].length).map((k) => ({ category: k, count: groups[k].length, reason: `Tidak ada worker lain dengan ${label[k]} Open.` }));
  const months = await computePayroll(w, { force: true });
  return ok("preview", { worker: w.name, status: w.status, orders: groups, targets, blockers, can_proceed: !blockers.length, total_orders: held.length, outstanding_idr: L.totalOutstanding(months), payroll: months });
}
async function resignMigrate(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (w.status !== "resigning") return refuse("Worker harus dalam status Resigning.");
  const target = { cr: p.target_cr, other: p.target_other, inrush: p.target_inrush };
  const held = await heldOrders(w.id, L.ACTIVE_QUEUE);
  if (!held.length) return ok("Tidak ada order untuk dimigrasi.", { migrated: 0, results: [] });
  for (const j of held) {
    const cat = L.orderCategory(j);
    if (!isUuid(target[cat])) return refuse(`Target tidak dipilih untuk ${cat === "inrush" ? "In Rush Service" : cat === "cr" ? "Candle Run" : "Other Service"}`, 400);
  }
  const workers = await loadWorkers();
  const rates = await ratesMap();
  const results = [];
  for (const j of held) {
    const cat = L.orderCategory(j);
    const to = workers.find((x) => x.id === target[cat]);
    const open = to && L.openWorkers(workers, j.product_label, cat === "inrush").some((x) => x.id === to.id);
    if (!open) {
      results.push({ order_id: j.order_id, ok: false, message: `${to?.name || "?"} tidak Open untuk ${j.product_label}${cat === "inrush" ? " (In Rush)" : ""}` });
      continue;
    }
    if (j.split_worker_id === w.id) {
      const order = await loadOrder(j.order_id);
      const slots = await slotsFor(j);
      const rate = j.worker_cost_snap != null ? Number(j.worker_cost_snap) : LG.calcProductRate(j.product_label, rates);
      const plan = L.resplitPlan({ slots, rate });
      const { data, error } = await sb().rpc("jsky_handover", {
        p_order: j.order_id, p_mode: "resplit", p_from: w.id, p_to: to.id, p_amount: plan.amount,
        p_note_out: `Resign split-out ${plan.remaining}/${plan.total} slot (${order?.order_code || j.order_id}) → ${to.name}`,
        p_note_in: `Resign split-in ${plan.remaining}/${plan.total} slot (${order?.order_code || j.order_id}) ← ${w.name}`,
        p_history: [{ mode: "resign", from: w.name, to: to.name, done: plan.done, total: plan.total, amount: plan.amount, at: nowIso() }],
        p_by: by(actor),
      });
      const okk = !error && data?.ok;
      results.push({ order_id: j.order_id, ok: okk, message: okk ? undefined : data?.code || error?.message });
      if (okk) {
        await deleteNotif(j);
        const fresh = await loadJ(j.order_id);
        if (order) await side(notifyAssigned(to, order, fresh || j, "split", plan), "notif resign split");
      }
    } else {
      const r = await reassign({ order_id: j.order_id, worker_id: to.id }, actor);
      results.push({ order_id: j.order_id, ok: r.ok, message: r.ok ? undefined : r.message });
    }
  }
  payCache = null;
  const moved = results.filter((r) => r.ok).length;
  await audit(actor, "jsky_admin", moved === results.length ? "jsky_resign_migrate" : "jsky_resign_migrate_partial", null, { worker: w.name }, { moved, total: results.length });
  if (moved < results.length) return { status: 409, ok: false, message: `Sebagian gagal (${results.length - moved}/${results.length}). Sukses: ${moved}.`, data: { results } };
  return ok(`✅ ${moved} order dimigrasi.`, { migrated: moved, results });
}
async function resignFinalize(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (w.status !== "resigning") return refuse("Worker harus dalam status Resigning.");
  const months = await computePayroll(w, { force: true });
  const amount = L.totalOutstanding(months);
  const paidSeen = (await pageAll(() => sb().from("jsky_finance").select("amount_idr, kind").eq("worker_id", w.id).in("kind", ["payment", "withdraw"]).order("id"))).reduce((a, f) => a + Math.abs(Number(f.amount_idr) || 0), 0);
  const { data, error } = await sb().rpc("jsky_resign_finalize", { p_worker: w.id, p_amount: amount, p_paid_seen: paidSeen, p_by: by(actor) });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) {
    const msg = { bad_status: `Status ${data?.status || "?"} — sudah difinalisasi?`, active_orders: `Masih ada ${data?.count} order aktif. Migrate dulu di Step 2.`, stale: "Payroll berubah, muat ulang." }[data?.code];
    return refuse(msg || "Ditolak");
  }
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_resign_finalize", null, { worker: w.name, status: "resigning" }, { status: "resigned", final_payment: data.final_payment });
  return ok(data.final_payment > 0 ? `✅ Dibayar Rp ${Number(data.final_payment).toLocaleString("id-ID")} + ${w.name} resigned (nama di-blacklist).` : `✅ ${w.name} resigned (tidak ada sisa upah).`, { final_payment: data.final_payment });
}

// ── Finance (addFinanceEntry / editFinanceEntry / deleteFinanceEntry) ──
const FIN_KINDS = ["bonus", "deduction", "payment", "withdraw"];
// Tahap 2: nominal wajib angka > 0 dan ≤ Rp50 jt (jenis menentukan tanda di payroll).
export const FIN_MAX_IDR = 50_000_000;
const FIN_PIN_KINDS = new Set(["payment", "withdraw"]);
export function financeAmountError(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return "Nominal wajib diisi.";
  const a = Number(v);
  if (!Number.isFinite(a)) return "Nominal tidak valid.";
  if (a <= 0) return "Nominal harus lebih dari 0 (jenis menentukan tambah/kurang).";
  if (a > FIN_MAX_IDR) return `Nominal maksimal Rp ${FIN_MAX_IDR.toLocaleString("id-ID")}.`;
  return null;
}
// Payment/withdraw memindahkan uang → route web wajib memverifikasi PIN owner dan mengirim
// pin_verified=true (field ini dibuang route dari input browser, lihat app/api/admin/joki/action).
const pinOk = (p) => p.pin_verified === true;
const PIN_MSG = "PIN owner wajib untuk entri pembayaran/withdraw.";
async function financeAdd(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  const kind = String(p.kind || "").toLowerCase();
  if (!FIN_KINDS.includes(kind)) return refuse("Jenis tidak valid. Pilih salah satu: Bonus, Deduction, Payment, Withdraw", 400);
  const amtErr = financeAmountError(p.amount);
  if (amtErr) return refuse(amtErr, 400);
  const amount = Math.round(Number(p.amount));
  if (FIN_PIN_KINDS.has(kind) && !pinOk(p)) return refuse(PIN_MSG, 403);
  const at = L.financeEntryDate({ month: p.month, week: p.week, now: nowDate() });
  const [note] = redactText(String(p.note || "").slice(0, 200));
  // request_id (UUID per dialog panel): klik ulang / ulang setelah timeout tidak mencatat entri kedua.
  return withRequestClaim(sb(), p.request_id, "jsky_finance_add", async () => {
    const { data, error } = await sb().from("jsky_finance").insert({ worker_id: w.id, happened_at: at.toISOString(), kind, amount_idr: amount, note: note || null, created_by: by(actor) }).select("id").single();
    payCache = null;
    if (error || !data?.id) return { ...refuse(`Gagal: ${String(error?.message || "tidak ada baris tersimpan").slice(0, 160)}`), uncertain: outcomeUnknown(error) };
    await audit(actor, "jsky_admin", "jsky_finance_add", null, null, { id: data.id, worker: w.name, kind, amount, at: at.toISOString() });
    return ok(`${kind} Rp ${Math.abs(amount).toLocaleString("id-ID")} untuk ${w.name}`, { id: data.id });
  }, { worker_id: w.id, kind, amount, month: p.month, week: p.week, note });
}
async function financeEdit(p, actor) {
  const id = Number(p.id);
  if (!Number.isInteger(id) || id <= 0) return refuse("id tidak valid", 400);
  const { data: cur } = await sb().from("jsky_finance").select("*").eq("id", id).maybeSingle();
  if (!cur) return refuse("Data tidak ditemukan.", 404);
  const patch = {};
  if (p.worker_id !== undefined) {
    const w = await loadWorker(p.worker_id);
    if (!w) return refuse("Worker tidak ditemukan.", 404);
    patch.worker_id = w.id;
  }
  if (p.kind !== undefined) {
    const k = String(p.kind).toLowerCase();
    if (!FIN_KINDS.includes(k)) return refuse("Jenis tidak valid. Pilih salah satu: Bonus, Deduction, Payment, Withdraw", 400);
    patch.kind = k;
  }
  if (p.amount !== undefined) {
    const amtErr = financeAmountError(p.amount);
    if (amtErr) return refuse(amtErr, 400);
    patch.amount_idr = Math.round(Number(p.amount));
  }
  // Entri pembayaran/withdraw (sebelum ATAU sesudah diubah) → PIN.
  if ((FIN_PIN_KINDS.has(cur.kind) || FIN_PIN_KINDS.has(patch.kind)) && !pinOk(p)) return refuse(PIN_MSG, 403);
  if (p.note !== undefined) patch.note = redactText(String(p.note || "").slice(0, 200))[0] || null;
  if (!Object.keys(patch).length) return refuse("Tidak ada perubahan", 400);
  const { error } = await sb().from("jsky_finance").update(patch).eq("id", id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_finance_edit", null, { id, worker_id: cur.worker_id, kind: cur.kind, amount: Number(cur.amount_idr) }, { id, ...patch });
  return ok("Entri diperbarui.");
}
async function financeDelete(p, actor) {
  const id = Number(p.id);
  if (!Number.isInteger(id) || id <= 0) return refuse("id tidak valid", 400);
  const { data: cur } = await sb().from("jsky_finance").select("kind, legacy_key").eq("id", id).maybeSingle();
  if (!cur) return refuse("Data tidak ditemukan.", 404);
  // Menghapus pembayaran/withdraw menaikkan sisa upah → ikut wajib PIN.
  if (FIN_PIN_KINDS.has(cur.kind) && !pinOk(p)) return refuse(PIN_MSG, 403);
  // Sama dengan Heart (heart_finance_void): data migrasi sistem lama tidak bisa dibatalkan.
  if (cur.legacy_key) return refuse("Data hasil migrasi sistem lama — tidak bisa dibatalkan. Tambahkan bonus/potongan lawan.");
  const reason = String(p.reason ?? "").trim().slice(0, 200) || null;
  const { data } = await sb().from("jsky_finance").delete().eq("id", id).select("*").maybeSingle();
  if (!data) return refuse("Data tidak ditemukan.", 404);
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_finance_delete", null, { id, worker_id: data.worker_id, kind: data.kind, amount: Number(data.amount_idr), happened_at: data.happened_at }, reason ? { voided: true, reason } : null);
  return ok("Entri dibatalkan.");
}
async function financeList(p) {
  let rows = await pageAll(() => {
    let q = sb().from("jsky_finance").select("id, worker_id, happened_at, kind, amount_idr, note, created_at, legacy_key").order("happened_at", { ascending: false });
    if (isUuid(p.worker_id)) q = q.eq("worker_id", p.worker_id);
    return q;
  });
  if (/^\d{4}-\d{2}$/.test(String(p.month || ""))) rows = rows.filter((f) => L.monthKeyWib(f.happened_at) === p.month);
  const names = nameMap(await loadWorkers());
  return ok("finance", { rows: rows.slice(0, 500).map((f) => ({ ...f, amount_idr: Number(f.amount_idr), worker: names[f.worker_id] || null })) });
}
// markWorkerPaidForMonth lama: Payment = sisa bulan itu, tanggal hari terakhir 18:00 WIB.
async function markMonthPaid(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  if (!/^\d{4}-\d{2}$/.test(String(p.month || ""))) return refuse("Format bulan tidak valid", 400);
  const months = await computePayroll(w, { force: true });
  const m = months.find((x) => x.monthKey === p.month);
  if (!m) return refuse(`Worker tidak ada di payroll ${p.month}`, 404);
  const rem = L.remainingToPay(m);
  if (rem <= 0) return refuse(`Sudah lunas (dibayar Rp ${m.paid.toLocaleString("id-ID")} dari Rp ${m.owed.toLocaleString("id-ID")})`);
  const { data, error } = await sb().rpc("jsky_mark_paid", { p_worker: w.id, p_month: `${p.month}-01`, p_owed: m.owed, p_paid_seen: m.paid, p_entry_at: L.monthPaymentDate(p.month).toISOString(), p_note: L.monthPaymentNote(p.month), p_by: by(actor), p_snapshot: m });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) return refuse(data?.code === "already_paid" ? "Sudah lunas (sisa Rp 0)" : "Data payroll berubah (mungkin sudah dibayar) — muat ulang.");
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_mark_month_paid", null, { worker: w.name, month: p.month, owed: m.owed, paid: m.paid }, { amount: data.amount });
  return ok(`Dibayar Rp ${Number(data.amount).toLocaleString("id-ID")} → ${w.name} (${L.monthPaymentNote(p.month).replace("Payment for ", "")})`, { amount: data.amount });
}
async function payroll(p) {
  if (isUuid(p.worker_id)) {
    const w = await loadWorker(p.worker_id);
    if (!w) return refuse("Worker tidak ditemukan.", 404);
    return ok("payroll", { worker: w.name, months: await computePayroll(w) });
  }
  const model = await payrollModel();
  const workers = await loadWorkers();
  return ok("payroll", { workers: workers.map((w) => ({ worker_id: w.id, worker: w.name, status: w.status, months: L.payrollMonthly(w.name, model) })) });
}

// ── Harga & tarif (updatePricingItem / addPricingItem / setJokiRateConfig) + audit ──
async function loadProduct(id) {
  if (!isUuid(id)) return null;
  const { data } = await sb().from("products").select("id, name, category, amount, price_idr, usd_price, notes, is_available, supplier, sort_order").eq("id", id).maybeSingle();
  return data?.supplier === JOKI_SUPPLIER ? data : null;
}
async function rateSet(p, actor) {
  const service = String(p.service || "").trim().slice(0, 100);
  if (!service) return refuse("Service wajib", 400);
  const rate = Math.round(Number(p.rate_idr));
  if (!(rate >= 0 && rate <= 50_000_000)) return refuse("Nilai tidak boleh negatif.", 400);
  const { data: prod } = await sb().from("products").select("price_idr").eq("supplier", JOKI_SUPPLIER).eq("name", service).maybeSingle();
  if (prod && rate > Number(prod.price_idr)) return refuse(`Tarif worker (${rate}) tidak boleh melebihi harga jual (${prod.price_idr}). Margin negatif diblokir.`);
  const { data: cur } = await sb().from("jsky_rates").select("rate_idr").eq("service", service).maybeSingle();
  if (cur && Number(cur.rate_idr) === rate) return ok("Tidak ada perubahan.", { unchanged: true });
  const { error } = await sb().from("jsky_rates").upsert({ service, rate_idr: rate, updated_at: nowIso(), updated_by: by(actor) });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  payCache = null;
  await audit(actor, "jsky_admin", "jsky_rate_change", null, { service, rate_idr: cur ? Number(cur.rate_idr) : null }, { service, rate_idr: rate });
  return ok(`Tarif ${service}: Rp ${rate.toLocaleString("id-ID")}`);
}
async function priceSet(p, actor) {
  const prod = await loadProduct(p.product_id);
  if (!prod) return refuse("Produk Joki tidak ditemukan", 404);
  const patch = {};
  if (p.price_idr !== undefined) {
    const n = Math.round(Number(p.price_idr));
    if (!(n >= 0 && n <= 50_000_000)) return refuse("Nilai tidak boleh negatif.", 400);
    patch.price_idr = n;
  }
  if (p.usd_price !== undefined) {
    const n = Number(p.usd_price);
    if (!(n >= 0 && n <= 10000)) return refuse("Nilai tidak boleh negatif.", 400);
    patch.usd_price = n;
  }
  if (p.days !== undefined) {
    const d = p.days === null || p.days === "" ? null : Math.round(Number(p.days));
    if (d !== null && !(d >= 1 && d <= 365)) return refuse("Days tidak valid", 400);
    patch.amount = d;
    patch.unit = d == null ? null : "day";
  }
  if (p.notes !== undefined) patch.notes = String(p.notes || "").slice(0, 200) || null;
  if (p.is_available !== undefined) patch.is_available = boolOf(p.is_available);
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, prod[k] ?? null]));
  const changed = Object.keys(patch).filter((k) => String(before[k]) !== String(patch[k]));
  if (!changed.length) return ok("Tidak ada perubahan.", { unchanged: true });
  if (patch.price_idr !== undefined) {
    const { data: r } = await sb().from("jsky_rates").select("rate_idr").eq("service", prod.name).maybeSingle();
    if (r && Number(r.rate_idr) > patch.price_idr) return refuse(`Tarif worker (${r.rate_idr}) tidak boleh melebihi harga jual (${patch.price_idr}). Margin negatif diblokir.`);
  }
  const { error } = await sb().from("products").update({ ...Object.fromEntries(changed.map((k) => [k, patch[k]])), ...(changed.includes("amount") ? { unit: patch.unit } : {}), updated_at: nowIso() }).eq("id", prod.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  othersCache = null;
  await audit(actor, "jsky_admin", "jsky_price_change", null, { product_id: prod.id, name: prod.name, ...Object.fromEntries(changed.map((k) => [k, before[k]])) }, { product_id: prod.id, name: prod.name, ...Object.fromEntries(changed.map((k) => [k, patch[k]])) });
  return ok(`${prod.name} diperbarui: ${changed.join(", ")}`);
}
const CAT_IN = { candle_run: "candle_run", "candle run": "candle_run", other: "other", "other service": "other", in_rush: "in_rush", "in rush service": "in_rush" };
async function priceAdd(p, actor) {
  const cat = CAT_IN[String(p.category || "").toLowerCase()];
  const name = String(p.name || "").trim().slice(0, 100);
  if (!cat || !name) return refuse("Kategori dan Nama wajib diisi.", 400);
  const idr = Math.round(Number(p.price_idr) || 0);
  const usd = Number(p.usd_price) || 0;
  const rate = Math.round(Number(p.rate_idr) || 0);
  if (idr < 0 || usd < 0 || rate < 0) return refuse("Nilai tidak boleh negatif.", 400);
  if (rate > idr) return refuse("Tarif worker tidak boleh melebihi harga jual.", 400);
  const { data: all } = await sb().from("products").select("name, sort_order, game_id").eq("supplier", JOKI_SUPPLIER);
  if ((all || []).some((x) => x.name.toLowerCase() === name.toLowerCase())) return refuse(`Item '${name}' sudah ada di PriceList.`);
  const { data: g } = await sb().from("games").select("id").eq("slug", JOKI_SLUG).maybeSingle();
  if (!g) return refuse("Game joki-sky tidak ada", 500);
  const days = p.days === undefined || p.days === null || p.days === "" ? null : Math.round(Number(p.days));
  const sku = `joki-sky-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
  const row = { game_id: g.id, name, category: cat, amount: days, unit: days == null ? null : "day", price_idr: idr, usd_price: usd, notes: String(p.notes || "").slice(0, 200) || null, is_available: boolOf(p.is_available), sort_order: (all || []).reduce((m, x) => Math.max(m, Number(x.sort_order) || 0), 0) + 10, supplier: JOKI_SUPPLIER, supplier_sku: sku };
  const { data: ins, error } = await sb().from("products").insert(row).select("id").single();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (rate > 0) await sb().from("jsky_rates").upsert({ service: name, rate_idr: rate, updated_at: nowIso(), updated_by: by(actor) });
  othersCache = null;
  await audit(actor, "jsky_admin", "jsky_price_add", null, null, { product_id: ins.id, name, category: cat, price_idr: idr, usd_price: usd, rate_idr: rate });
  return ok(`Item '${name}' ditambahkan.`, { product_id: ins.id });
}
async function rateConfigSet(p, actor) {
  const mode = String(p.mode || "").toLowerCase().trim();
  if (mode !== "percentage" && mode !== "perservice") return refuse("Mode harus 'percentage' atau 'perservice'", 400);
  const pct = Number(p.pct);
  if (mode === "percentage" && !(pct > 0 && pct < 100)) return refuse("Pct harus 1-99", 400);
  const st = await getSettings(true);
  await setSetting("rate_mode", mode);
  if (mode === "percentage") await setSetting("worker_pct", pct);
  await audit(actor, "jsky_admin", "jsky_rate_config", null, { mode: st.rateMode, pct: st.workerPct }, { mode, pct: mode === "percentage" ? pct : st.workerPct });
  return ok(`Mode tarif Joki: ${mode === "percentage" ? `${pct}% dari harga jual IDR` : "per layanan (tarif worker)"}`);
}

// ── Promo bundle ──
async function promoAdd(p, actor) {
  const v = L.validateBundleRule(p);
  if (!v.ok) return refuse(v.message, 400);
  const { data: ex } = await sb().from("jsky_promo_rules").select("rule_id").eq("rule_id", v.rule_id).maybeSingle();
  if (ex) return refuse(`RuleID ${v.rule_id} sudah ada`);
  const { ok: _o, ...row } = v;
  const { error } = await sb().from("jsky_promo_rules").insert(row);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "jsky_admin", "jsky_promo_add", null, null, row);
  return ok(`Bundle rule ${v.rule_id} ditambahkan`);
}
async function promoUpdate(p, actor) {
  const id = String(p.rule_id || "").trim().toUpperCase();
  const { data: cur } = await sb().from("jsky_promo_rules").select("*").eq("rule_id", id).maybeSingle();
  if (!cur) return refuse("Baris tidak ditemukan", 404);
  const v = L.validateBundleRule({ ...cur, ...p, rule_id: id, active: p.active === undefined ? cur.active : p.active });
  if (!v.ok) return refuse(v.message, 400);
  const { ok: _o, rule_id: _r, ...row } = v;
  const { error } = await sb().from("jsky_promo_rules").update(row).eq("rule_id", id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "jsky_admin", "jsky_promo_update", null, cur, { rule_id: id, ...row });
  return ok(`Bundle rule ${id} diperbarui`);
}
async function promoToggle(p, actor) {
  const id = String(p.rule_id || "").trim().toUpperCase();
  const { data: cur } = await sb().from("jsky_promo_rules").select("rule_id, active").eq("rule_id", id).maybeSingle();
  if (!cur) return refuse("Baris tidak ditemukan", 404);
  await sb().from("jsky_promo_rules").update({ active: !cur.active }).eq("rule_id", id).eq("active", cur.active);
  await audit(actor, "jsky_admin", "jsky_promo_toggle", null, { rule_id: id, active: cur.active }, { rule_id: id, active: !cur.active });
  return ok(!cur.active ? "Rule diaktifkan" : "Rule dinonaktifkan", { active: !cur.active });
}
async function promoDelete(p, actor) {
  const id = String(p.rule_id || "").trim().toUpperCase();
  const { data } = await sb().from("jsky_promo_rules").delete().eq("rule_id", id).select("*").maybeSingle();
  if (!data) return refuse("Baris tidak ditemukan", 404);
  await audit(actor, "jsky_admin", "jsky_promo_delete", null, data, null);
  return ok("Rule dihapus");
}

// ── Blacklist (lama: Settings "Blacklist", dicocokkan setelah normalizeContact) ──
async function blacklistAdd(p, actor) {
  const contact = p.contact ? L.normalizeContact(p.contact).slice(0, 100) : null;
  const fc = p.friend_code ? String(p.friend_code).trim().slice(0, 200) : null;
  if (!contact && !fc) return refuse("Isi kontak atau friend code", 400);
  if (contact) {
    const { data: ex } = await sb().from("jsky_blacklist").select("id").eq("contact", contact).maybeSingle();
    if (ex) return refuse("Sudah ada di blacklist.");
  }
  const { data, error } = await sb().from("jsky_blacklist").insert({ contact, friend_code: fc, reason: p.reason ? String(p.reason).slice(0, 200) : null, created_by: by(actor) }).select("id").single();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "jsky_admin", "jsky_blacklist_add", null, null, { id: data.id, contact, friend_code: fc });
  return ok(`${contact || fc} masuk blacklist.`, { id: data.id });
}
async function blacklistRemove(p, actor) {
  const id = Number(p.id);
  if (!Number.isInteger(id) || id <= 0) return refuse("id tidak valid", 400);
  const { data } = await sb().from("jsky_blacklist").delete().eq("id", id).select("id, contact, friend_code").maybeSingle();
  if (!data) return refuse("Data tidak ditemukan.", 404);
  await audit(actor, "jsky_admin", "jsky_blacklist_remove", null, data, null);
  return ok(`${data.contact || data.friend_code} dihapus dari blacklist.`);
}
/** Dipakai checkout (Tahap C) & tes: kontak / friend code diblokir? */
export async function isBlacklisted({ contact, friendCode }) {
  const c = contact ? L.normalizeContact(contact) : null;
  if (c) {
    const { data } = await sb().from("jsky_blacklist").select("id").eq("contact", c).maybeSingle();
    if (data) return true;
  }
  if (friendCode) {
    const { data } = await sb().from("jsky_blacklist").select("id").eq("friend_code", String(friendCode).trim()).maybeSingle();
    if (data) return true;
  }
  return false;
}

// ── Settings non-rahasia ──
export const SETTING_RULES = {
  store_open: "bool",
  announcement: "text",
  announcement_en: "text",
  announcement_expires_at: "date",
  reset_hour_wib: [0, 23],
  inrush_deadline_hour: [0, 23],
  inrush_fee_idr: [0, 100000],
  auto_cancel_hours: [1, 720],
  max_orders_per_hour: [1, 500],
  max_unpaid_per_contact: [1, 50],
  max_qty_per_item: [1, 100],
  dup_block_seconds: [0, 600],
  submit_cooldown_seconds: [0, 600],
  reorder_discount_pct: [0, 99],
};
export function validSetting(key, value) {
  const rule = SETTING_RULES[key];
  if (!rule) return { ok: false, reason: "Kunci tidak dikenal" };
  const v = value == null ? "" : String(value).trim();
  if (rule === "bool") return v === "true" || v === "false" ? { ok: true, value: v } : { ok: false, reason: "Harus true/false" };
  if (rule === "text") return { ok: true, value: v.slice(0, 500) };
  if (rule === "date") return v === "" || !Number.isNaN(Date.parse(v)) ? { ok: true, value: v } : { ok: false, reason: "Tanggal tidak valid" };
  const n = Number(v);
  if (v === "" || !Number.isFinite(n) || n < rule[0] || n > rule[1]) return { ok: false, reason: `Angka ${rule[0]}–${rule[1]}` };
  return { ok: true, value: String(n) };
}
async function settingSet(p, actor) {
  const key = String(p.key || "");
  const v = validSetting(key, p.value);
  if (!v.ok) return refuse(v.reason, 400);
  const st = await getSettings(true);
  await setSetting(key, v.value);
  await audit(actor, "jsky_admin", "jsky_setting", null, { key, value: st.raw[key] ?? null }, { key, value: v.value });
  return ok(`${key} diperbarui`);
}

// ── Detail order admin (slot + foto bertanda tangan + status kredensial, TANPA isi kredensial) ──
async function adminOrderDetail(p) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return error;
  const st = await getSettings();
  const proofs = await proofsOf([j.order_id], { withDeleted: true });
  const names = nameMap(await loadWorkers());
  const slots = await slotsFor(j, proofs.filter((x) => !x.deleted_at), names);
  const { data: cred } = await sb().from("jsky_credentials").select("created_at, purge_after, purged_at, ciphertext").eq("order_id", j.order_id).maybeSingle();
  const { data: acc } = await sb().from("jsky_credential_access").select("user_id, role, accessed_at").eq("order_id", j.order_id).order("accessed_at", { ascending: false }).limit(50);
  const { legacy_raw: _raw, ...jr } = j;
  return ok("detail", {
    order: { ...jr, worker: names[j.worker_id] || null, split_worker: names[j.split_worker_id] || null, preferred_worker: names[j.preferred_worker_id] || null, order_code: order.order_code, status: order.status, total_idr: Number(order.total_idr), payment_method: order.payment_method, paid_at: order.paid_at, refunded_at: order.refunded_at },
    slots: slotSummary(slots),
    proofs: await proofViews(proofs.filter((x) => !x.deleted_at), names, { resetHour: st.resetHour }),
    deleted_proofs: proofs.filter((x) => x.deleted_at).length,
    credentials: cred ? { exists: !!cred.ciphertext, created_at: cred.created_at, purge_after: cred.purge_after, purged_at: cred.purged_at, access_log: (acc || []).map((a) => ({ role: a.role, user_id: a.user_id, at: a.accessed_at })) } : null,
  });
}
// Admin hapus foto bukti yang salah (kapan saja selama order masih berjalan, tanpa batas reset),
// tercatat di audit. Slot kembali kosong; file dibuang dari bucket.
async function adminProofDelete(p, actor) {
  const reason = String(p.reason ?? "").trim().slice(0, 200);
  // extra_id → hapus SATU foto tambahan (slot tidak berubah).
  if (p.extra_id != null && p.extra_id !== "") return adminExtraDelete(p, actor, reason);
  const id = Number(p.proof_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("proof_id tidak valid", 400);
  if (reason.length < 3) return refuse("Alasan hapus foto wajib diisi", 400);
  const { data: pr } = await sb().from("jsky_proofs").select("*").eq("id", id).maybeSingle();
  if (!pr || pr.deleted_at) return refuse("Foto tidak ditemukan (mungkin sudah dihapus)", 404);
  if (p.order_id && pr.order_id !== p.order_id) return refuse("Foto bukan milik order ini", 400);
  const j = await loadJ(pr.order_id);
  if (!j) return refuse("Order tidak ditemukan", 404);
  if (j.queue_status !== "running") return refuse(`Order ${j.queue_status === "done" ? "sudah selesai" : j.queue_status} — foto hanya bisa dihapus selama order berjalan.`);
  if (j.complaint === "refund") return refuse("Order sudah di-refund, foto tidak bisa dihapus.");
  // RPC atomik (migrasi 2026122101): slot yang punya foto tambahan → foto tambahan tertua naik
  // jadi foto utama (slot tetap terisi). Fungsi belum ada → alur lama (tanpa foto tambahan).
  let promoted = false;
  const rp = await sb().rpc("jsky_proof_delete_admin", { p_id: id, p_at: nowIso() });
  if (rp.error && !isMissingRpcSignature(rp.error)) return refuse(`Gagal menghapus: ${String(rp.error.message).slice(0, 120)}`);
  if (!rp.error) {
    if (!rp.data?.ok) {
      const msg = { not_found: "Foto sudah dihapus admin/worker lain — muat ulang.", not_running: "Order berubah bersamaan — foto tidak dihapus. Muat ulang.", refunded: "Order sudah di-refund, foto tidak bisa dihapus." }[rp.data?.code];
      return refuse(msg || "Gagal menghapus, muat ulang.");
    }
    promoted = !!rp.data.promoted;
  } else {
    const { data: del } = await sb().from("jsky_proofs").update({ deleted_at: nowIso() }).eq("id", id).is("deleted_at", null).select("id").maybeSingle();
    if (!del) return refuse("Foto sudah dihapus admin/worker lain — muat ulang.");
    // Cek ulang setelah update: bila order berubah bersamaan (selesai/refund), kembalikan.
    const after = await loadJ(pr.order_id);
    if (!after || after.queue_status !== "running" || after.complaint === "refund") {
      await sb().from("jsky_proofs").update({ deleted_at: null }).eq("id", id);
      return refuse("Order berubah bersamaan — foto tidak dihapus. Muat ulang.");
    }
  }
  await removeFileIfUnused(pr.storage_path, "hapus file foto (admin)");
  payCache = null;
  const names = nameMap(await loadWorkers());
  await audit(actor, "jsky_admin", "jsky_proof_delete_admin", pr.order_id, { proof_id: id, service: pr.service, day: pr.day, is_bonus: !!pr.is_bonus, worker: names[pr.worker_id] || null, uploaded_at: pr.uploaded_at, legacy: !pr.storage_path }, { deleted: true, reason, ...(promoted ? { promoted_extra_id: rp.data.promoted_extra_id ?? null, slot_kept: true } : {}) });
  const label = `${pr.is_bonus ? "bonus " : ""}${pr.service} hari ${pr.day ?? pr.legacy_day ?? "?"}`;
  return ok(promoted ? `Foto utama ${label} dihapus. Foto tambahan berikutnya jadi foto utama — slot tetap terisi.` : `Foto ${label} dihapus. Slot kembali kosong.`, { promoted });
}
async function adminExtraDelete(p, actor, reason) {
  const id = Number(p.extra_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("extra_id tidak valid", 400);
  if (reason.length < 3) return refuse("Alasan hapus foto wajib diisi", 400);
  const { data: ex, error: fe } = await sb().from("jsky_proof_extras").select("id, order_id, deleted_at").eq("id", id).maybeSingle();
  if (fe && isMissingTable(fe)) return refuse(EXTRA_OFF_MSG, 503);
  if (!ex || ex.deleted_at) return refuse("Foto tidak ditemukan (mungkin sudah dihapus)", 404);
  if (p.order_id && ex.order_id !== p.order_id) return refuse("Foto bukan milik order ini", 400);
  const { data: del, error } = await sb().rpc("jsky_proof_extra_delete", { p_id: id, p_worker: null, p_since: null, p_at: nowIso(), p_admin: true });
  if (error) return refuse(`Gagal menghapus: ${String(error.message).slice(0, 120)}`);
  if (!del?.ok) {
    const msg = { not_found: "Foto sudah dihapus admin/worker lain — muat ulang.", not_running: `Order ${del?.status === "done" ? "sudah selesai" : del?.status || "berubah"} — foto hanya bisa dihapus selama order berjalan.`, refunded: "Order sudah di-refund, foto tidak bisa dihapus." }[del?.code];
    return refuse(msg || "Gagal menghapus, muat ulang.");
  }
  await removeFileIfUnused(del.storage_path, "hapus file foto tambahan (admin)");
  const names = nameMap(await loadWorkers());
  await audit(actor, "jsky_admin", "jsky_proof_extra_delete_admin", del.order_id, { extra_id: id, proof_id: del.proof_id, service: del.service, day: del.day, is_bonus: !!del.is_bonus, worker: names[del.worker_id] || null, uploaded_at: del.uploaded_at }, { deleted: true, reason });
  return ok(`Foto tambahan ${del.is_bonus ? "bonus " : ""}${del.service} hari ${del.day ?? "?"} dihapus. Slot tetap terisi.`);
}
// Rincian upah per order satu worker per bulan (admin; sama dengan tab Upah worker).
async function adminPayrollDetail(p) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan.", 404);
  return workerPayrollDetail(w, p, { admin: true });
}

// Notif Telegram "order baru" yang gagal terkirim (3 percobaan langsung habis) → dicoba lagi
// tiap 15 menit. Hanya order web baru (bukan migrasi) yang running ≤ 3 hari, worker punya grup TG.
// Status percobaan DISIMPAN DI DB (migrasi 2026121601: jsky_orders.notify_worker_id,
// notify_attempts, notify_last_at, notify_delivered_at) per worker efektif → batas
// NOTIFY_RETRY.max percobaan TOTAL (tidak reset saat VPS restart). Percobaan dicatat (klaim
// atomik) SEBELUM kirim; kirim sukses = terkirim walau tanpa message id (tidak pernah dikirim
// ulang). Kolom belum ada (migrasi belum di-apply) → job diam (tidak mengirim apa pun).
export const NOTIFY_RETRY = { minAgeMs: 2 * 60_000, maxAgeMs: 3 * 864e5, max: 5, gapMs: 14 * 60_000 };
export function _resetNotifyRetry() {}
/** Rencana split untuk teks notif (sisa/total) dari riwayat split terakhir. */
export function splitPlanFromHistory(j) {
  const h = Array.isArray(j?.split_history) ? [...j.split_history].reverse().find((x) => x?.mode === "split") : null;
  if (!h || !(Number(h.total) > 0)) return null;
  const total = Number(h.total);
  return { total, done: Number(h.done) || 0, remaining: Math.max(0, total - (Number(h.done) || 0)), amount: Number(h.amount) || 0 };
}
/** Perlu dicoba ulang? (murni; dites). */
export function notifyRetryDue(j, workerId, nowMs) {
  const same = j.notify_worker_id === workerId;
  if (same && j.notify_delivered_at) return false;
  const n = same ? Number(j.notify_attempts) || 0 : 0;
  if (n >= NOTIFY_RETRY.max) return false;
  if (same && j.notify_last_at && nowMs - new Date(j.notify_last_at).getTime() < NOTIFY_RETRY.gapMs) return false;
  return true;
}
// Catat "terkirim" (best-effort; kolom bisa belum ada sebelum migrasi).
async function markNotifyDelivered(orderId, workerId) {
  const { error } = await sb().from("jsky_orders").update({ notify_worker_id: workerId, notify_delivered_at: nowIso() }).eq("order_id", orderId);
  if (error && !/notify_/i.test(String(error.message || ""))) await logJokiError("cron", "notify_mark", orderId, error.message);
}
export async function retryAssignNotifs() {
  const now = nowDate().getTime();
  const rows0 = await pageAll(() =>
    sb()
      .from("jsky_orders")
      .select("*")
      .eq("queue_status", "running")
      .is("worker_tg_message_id", null)
      .is("legacy_record_id", null)
      .gte("assigned_at", new Date(now - NOTIFY_RETRY.maxAgeMs).toISOString())
      .lte("assigned_at", new Date(now - NOTIFY_RETRY.minAgeMs).toISOString())
      .order("assigned_at"),
  );
  const rows = rows0.filter((j) => j.source !== "migrated");
  if (!rows.length) return ok("notif ulang: 0", { sent: 0 });
  if (!("notify_attempts" in rows[0])) return ok("notif ulang: menunggu migrasi 2026121601", { sent: 0, skipped: true });
  const workers = await loadWorkers();
  let sent = 0;
  let tried = 0;
  for (const j of rows) {
    const w = workers.find((x) => x.id === effectiveWorkerId(j));
    if (!w?.tg_chat_id || w.status !== "active") continue;
    if (!notifyRetryDue(j, w.id, now)) continue;
    const order = await loadOrder(j.order_id);
    if (!order) continue;
    // Klaim atomik: naikkan percobaan dulu (cocokkan nilai lama) → 2 proses tidak kirim dobel,
    // dan percobaan tetap terhitung walau proses mati setelah kirim.
    const same = j.notify_worker_id === w.id;
    const n = same ? Number(j.notify_attempts) || 0 : 0;
    // Worker efektif berganti (reassign/split) → hitungan & tanda terkirim mulai dari nol.
    let cq = sb().from("jsky_orders").update({ notify_worker_id: w.id, notify_attempts: n + 1, notify_last_at: nowIso(), ...(same ? {} : { notify_delivered_at: null }) }).eq("order_id", j.order_id).is("worker_tg_message_id", null);
    if (same) cq = cq.is("notify_delivered_at", null);
    cq = j.notify_worker_id ? cq.eq("notify_worker_id", j.notify_worker_id) : cq.is("notify_worker_id", null);
    cq = j.notify_attempts == null ? cq.is("notify_attempts", null) : cq.eq("notify_attempts", j.notify_attempts);
    const { data: claimed } = await cq.select("order_id").maybeSingle();
    if (!claimed) continue;
    tried++;
    const kind = j.split_worker_id ? "split" : j.reorder_of ? "reorder" : "new";
    let prevCode = null;
    if (j.reorder_of) {
      const { data } = await sb().from("orders").select("order_code").eq("id", j.reorder_of).maybeSingle();
      prevCode = data?.order_code || null;
    }
    const split = kind === "split" ? splitPlanFromHistory(j) : null;
    const r = await NT()
      .sendJoki(w.tg_chat_id, NT().buildAssignMessage({ order, j, kind, prevCode, split, now: nowDate(), env: envOf() }), { env: envOf() })
      .catch(() => ({ ok: false }));
    if (!r?.ok) continue;
    sent++;
    // Terkirim: simpan message id (bila ada) + tanda terkirim → tidak pernah dikirim ulang.
    const patch = { notify_worker_id: w.id, notify_delivered_at: nowIso() };
    if (r.messageId) Object.assign(patch, { worker_tg_chat_id: String(w.tg_chat_id), worker_tg_message_id: r.messageId });
    const { error: se } = await sb().from("jsky_orders").update(patch).eq("order_id", j.order_id);
    if (se) await logJokiError("cron", "notify_retry_save", j.order_id, se.message);
    await audit({ label: "cron" }, "jsky_cron", "jsky_notify_retry", j.order_id, null, { worker: w.name, attempt: n + 1, message_id: !!r.messageId });
  }
  return ok(`notif ulang: ${sent}/${tried} terkirim`, { sent, tried });
}

async function adminReveal(p, actor) {
  const { j, error } = await loadOJ(p.order_id);
  if (error) return error;
  if (j.login_method !== "login") return refuse("Order ini Via Carry (tanpa login).", 400);
  // 'owner' hanya bila email akun (diambil ulang dari Auth, bukan label) ∈ OWNER_EMAILS; selain itu 'admin'.
  const ownerCheck = D.isOwner || (await import("../owner-report.js")).isOwner;
  const role = (await ownerCheck(actor, { env: envOf() }).catch(() => false)) ? "owner" : "admin";
  const r = await revealFor(j.order_id, actor, role);
  if (r.ok) await audit(actor, "jsky_admin", "jsky_reveal_credentials", j.order_id, null, { role });
  return r;
}

// ═══ CRON ═══════════════════════════════════════════════════
// checkConsistency lama (NO_WORKER / UNPAID_RUNNING) + cek model baru → peringatan owner.
export async function checkConsistency() {
  const since = new Date(nowDate().getTime() - 7 * 864e5).toISOString();
  const open = await pageAll(() => sb().from("jsky_orders").select("*").in("queue_status", ["waiting", "running"]).order("order_id"));
  const recent = await pageAll(() => sb().from("jsky_orders").select("*").eq("queue_status", "done").gte("updated_at", since).order("order_id"));
  const all = [...open, ...recent];
  const meta = {};
  const ids = all.map((j) => j.order_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb().from("orders").select("id, order_code, status, paid_at, refunded_at").in("id", ids.slice(i, i + 200));
    for (const o of data || []) meta[o.id] = o;
  }
  const workers = Object.fromEntries((await loadWorkers()).map((w) => [w.id, w]));
  const issues = [];
  for (const j of all) {
    const list = L.consistencyIssues(j, meta[j.order_id], workers, nowDate());
    if (list.length) issues.push({ order_id: j.order_id, ref: meta[j.order_id]?.order_code || j.legacy_record_id || j.order_id.slice(0, 8), issues: list });
  }
  if (issues.length) {
    const lines = issues.slice(0, 30).map((x) => `• ${N.esc(x.ref)}: ${N.esc(x.issues.join("; "))}`);
    await side(alertOwner(`🔍 <b>Cek konsistensi Joki</b> — ${issues.length} masalah\n${lines.join("\n")}`, { title: `Cek konsistensi Joki — ${issues.length} masalah` }), "alert konsistensi");
  }
  return ok(`${issues.length} masalah`, { issues });
}
// GC file yatim bucket joki-proof (tahap 2): objek > 2 jam tanpa baris jsky_proofs aktif
// (URL unggah diminta tapi tidak di-commit, commit ditolak, atau hapus file gagal).
// Hanya mode live (cron.js); mode bayangan tidak menjalankan ini.
export const PROOF_GC_AGE_MS = 2 * 3600_000;
export async function gcOrphanProofs({ limit = 500 } = {}) {
  const before = new Date(nowDate().getTime() - PROOF_GC_AGE_MS).toISOString();
  const { data, error } = await sb().rpc("jsky_proof_orphans", { p_before: before, p_limit: limit });
  if (error) throw new Error(`orphans: ${error.message}`);
  const names = (Array.isArray(data) ? data : []).filter((n) => typeof n === "string" && n);
  if (!names.length) return ok("0 file yatim", { removed: 0 });
  // Cek ulang (bila ada commit di sela RPC dan hapus): path yang kini punya baris aktif dilewati.
  const live = new Set();
  for (let i = 0; i < names.length; i += 50) {
    const { data: rows, error: le } = await sb().from("jsky_proofs").select("storage_path").in("storage_path", names.slice(i, i + 50)).is("deleted_at", null);
    if (le) throw new Error(`cek ulang orphans: ${le.message}`); // jangan hapus tanpa pengaman
    for (const r of rows || []) live.add(r.storage_path);
    // Foto tambahan aktif juga bukan yatim (tabel belum ada = tidak ada foto tambahan).
    const { data: ex, error: ee } = await sb().from("jsky_proof_extras").select("storage_path").in("storage_path", names.slice(i, i + 50)).is("deleted_at", null);
    if (ee && !isMissingTable(ee)) throw new Error(`cek ulang orphans (foto tambahan): ${ee.message}`);
    for (const r of ex || []) live.add(r.storage_path);
  }
  const gone = names.filter((n) => !live.has(n));
  let removed = 0;
  for (let i = 0; i < gone.length; i += 100) {
    const chunk = gone.slice(i, i + 100);
    const { error: re } = await bucket().remove(chunk);
    if (re) await logJokiError("cron", "proof_gc", null, re.message || "remove gagal");
    else removed += chunk.length;
  }
  if (removed) await audit({ label: "cron" }, "jsky_cron", "jsky_proof_gc", null, null, { removed, before });
  return ok(`${removed} file yatim dihapus`, { removed });
}
// Order unpaid kedaluwarsa memakai expirer orders umum (QRIS 60 mnt, lainnya ORDER_EXPIRY_HOURS);
// di sini antrean Joki-nya ikut ditutup + kredensial dijadwalkan hapus.
export async function syncExpired(actor = { label: "cron" }) {
  const waiting = await pageAll(() => sb().from("jsky_orders").select("order_id, queue_status").eq("queue_status", "waiting").order("order_id"));
  let n = 0;
  const ids = waiting.map((j) => j.order_id);
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb().from("orders").select("id, status").in("id", ids.slice(i, i + 200)).in("status", ["expired", "cancelled"]);
    for (const o of data || []) {
      const { data: u } = await sb().from("jsky_orders").update({ queue_status: "cancelled" }).eq("order_id", o.id).eq("queue_status", "waiting").select("order_id").maybeSingle();
      if (u) {
        n++;
        await sb().from("jsky_credentials").update({ purge_after: C.purgeAfter(nowDate()) }).eq("order_id", o.id).is("purged_at", null);
        await audit(actor, "jsky_cron", "jsky_expire", o.id, { queue_status: "waiting" }, { queue_status: "cancelled", order_status: o.status });
      }
    }
  }
  return ok(`${n} order Joki ditutup (kedaluwarsa/batal)`, { closed: n });
}
export async function purgeCredentials() {
  const { data, error } = await sb().rpc("jsky_cred_purge_due", { p_days: C.PURGE_DAYS });
  if (error) throw new Error(`purge kredensial: ${error.message}`);
  if (data?.purged) await audit({ label: "cron" }, "jsky_cron", "jsky_cred_purge", null, null, data);
  return ok(`kredensial: ${data?.scheduled || 0} dijadwalkan, ${data?.purged || 0} dihapus`, data);
}
export async function claimCronRun(job, period) {
  const { error } = await sb().from("jsky_cron_runs").insert({ job, period: String(period) });
  if (!error) return { claimed: true };
  if (error.code === "23505" || /duplicate key/i.test(String(error.message))) return { claimed: false, reason: "sudah jalan" };
  return { claimed: false, reason: `kunci cron gagal: ${String(error.message).slice(0, 120)}`, error: true };
}
// sendMonthlyFinalPayrollJoki lama → ringkasan bulan lalu ke panel (recordAlert) + grup worker (opsional).
export async function monthlyPayroll() {
  const cur = L.monthKeyWib(nowDate());
  const [y, mo] = cur.split("-").map(Number);
  const prev = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  const lock = await claimCronRun("monthly_payroll", prev);
  if (!lock.claimed) {
    if (lock.error) throw new Error(lock.reason);
    return ok(`payroll ${prev} dilewati (${lock.reason})`);
  }
  try {
    const model = await payrollModel(true);
    const workers = (await loadWorkers()).filter((w) => w.status === "active");
    const lines = [];
    for (const w of workers) {
      const m = L.payrollMonthly(w.name, model).find((x) => x.monthKey === prev);
      const owed = m?.owed || 0;
      const toPay = L.remainingToPay(m);
      lines.push(`• ${N.esc(w.name)}: total Rp ${owed.toLocaleString("id-ID")}, harus dibayar Rp ${toPay.toLocaleString("id-ID")}`);
      if (w.tg_chat_id && String(envOf().JOKI_PAYROLL_TG || "true") !== "false") {
        const msg = `💰 <b>FINAL PAYROLL ${N.esc(w.name)}</b> — ${N.esc(prev)}\n\n${m && (owed > 0 || m.paid > 0) ? `Total Earned: <b>Rp ${owed.toLocaleString("id-ID")}</b>\nHarus dibayar: <b>Rp ${toPay.toLocaleString("id-ID")}</b>` : "Belum ada earnings bulan ini."}\n\nBulan baru sudah dimulai. Semangat! 🚀`;
        await side(NT().sendJoki(w.tg_chat_id, msg, { env: envOf() }), "payroll worker");
      }
    }
    await side(alertOwner(`💰 <b>Payroll Joki ${N.esc(prev)}</b>\n${lines.join("\n") || "Tidak ada worker aktif."}`, { title: `Payroll Joki ${prev}`, level: "info" }), "payroll owner");
    return ok(`payroll ${prev}: ${lines.length} worker`);
  } catch (e) {
    await sb().from("jsky_cron_runs").delete().eq("job", "monthly_payroll").eq("period", prev);
    throw e;
  }
}

// ═══ PEMBELI (lewat route web yang SUDAH memverifikasi pemilik: akun / kontak) ═══
async function buyerLoad(p) {
  const { j, order, error } = await loadOJ(p.order_id);
  if (error) return { error: refuse("Order not found.", 404) };
  return { j, order, verified: p.verified === true };
}
// checkOrder lama. Tanpa verifikasi: status, progres slot & antrean saja.
async function buyerView(p) {
  const { j, order, verified, error } = await buyerLoad(p);
  if (error) return error;
  const st = await getSettings();
  const workers = await loadWorkers();
  const names = nameMap(workers);
  const proofs = await proofsOf([j.order_id]);
  const slots = await slotsFor(j, proofs, names);
  const holderId = effectiveWorkerId(j);
  const holder = workers.find((w) => w.id === holderId) || null;
  // Antrean (sama dengan Heart): scope "waiting" = menunggu worker (antre global order dibayar
  // tanpa worker), scope "worker" = antrean order berjalan worker-nya. Hanya angka.
  let queue = null;
  if (holderId && j.queue_status === "running") {
    const list = await heldOrders(holderId, ["running"]);
    const pos = list.findIndex((x) => x.order_id === j.order_id);
    if (pos >= 0) queue = { position: pos + 1, total: list.length, ahead: pos, scope: "worker" };
  } else if (!holderId && j.queue_status === "waiting" && order.paid_at && ["paid", "fulfilling"].includes(order.status)) {
    const waiting = await pageAll(() => sb().from("jsky_orders").select("order_id, created_at").eq("queue_status", "waiting").is("worker_id", null).order("created_at"));
    const paid = new Set();
    const ids = waiting.map((x) => x.order_id);
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await sb().from("orders").select("id").in("id", ids.slice(i, i + 200)).in("status", ["paid", "fulfilling"]).not("paid_at", "is", null);
      for (const o of data || []) paid.add(o.id);
    }
    const list = waiting.filter((x) => paid.has(x.order_id));
    const pos = list.findIndex((x) => x.order_id === j.order_id);
    if (pos >= 0) queue = { position: pos + 1, total: list.length, ahead: pos, scope: "waiting" };
  }
  const refund = j.complaint ? { state: j.complaint, requested_at: j.refund_meta?.at || null } : null;
  const base = {
    order_code: order.order_code,
    status: order.status,
    queue_status: j.queue_status,
    product_label: j.product_label,
    items: (j.items || []).map((i) => ({ service: i.service, qty: i.qty, days: i.days ?? null })),
    promo_gifts: j.promo_gifts || [],
    inrush: !!j.inrush,
    schedule: j.schedule || "after",
    created_at: j.created_at,
    assigned_at: j.assigned_at,
    completed_at: j.completed_at,
    reset_hour_wib: st.resetHour,
    progress: { ...L.slotProgress(slots), services: slots.services.map((s) => ({ service: s.service, total: s.total, uploaded: s.uploaded })), bonus_services: slots.bonusServices.map((s) => ({ service: s.service, total: s.total, uploaded: s.uploaded })) },
    worker: holder ? { status: holder.work_status, name: verified ? L.workerDisplayName(holder.name) : null } : null,
    queue,
    can_rate: verified && j.queue_status === "done" && j.rating == null,
    refund,
  };
  if (!verified) return ok("order", { ...base, verified: false });
  const can = L.buyerRefundBlock({ order, j, slots });
  return ok("order", {
    ...base,
    verified: true,
    contact: j.contact,
    customer_name: j.customer_name,
    login_method: j.login_method,
    login_platform: j.login_platform,
    friend_code: j.login_method === "gandeng" ? j.friend_code : null,
    customer_note: j.customer_note,
    worker_note: j.worker_note,
    wa_group_url: j.queue_status === "running" ? holder?.wa_group_url || null : null,
    reassigned_from: (j.ex_workers || []).map(L.workerDisplayName),
    timeline: await proofViews(proofs, names, {}),
    rating: j.rating,
    feedback: j.feedback,
    can_request_refund: !can,
    refund_block_reason: can,
    total_idr: Number(order.total_idr),
  });
}
// rateOrder lama: hanya Completed, sekali.
async function buyerRate(p, actor) {
  const { j, verified, error } = await buyerLoad(p);
  if (error) return error;
  if (!verified) return refuse("Please verify with the contact used for this order.", 403);
  const rating = parseInt(p.rating, 10);
  if (!(rating >= 1 && rating <= 5)) return refuse("Pick 1 to 5 stars.", 400);
  if (j.queue_status !== "done") return refuse("Only completed orders can be rated.");
  if (j.rating != null) return refuse("Already rated.");
  const [feedback] = redactText(String(p.feedback || "").slice(0, 500));
  const { data: u } = await sb().from("jsky_orders").update({ rating, feedback: feedback || null, rated_at: nowIso() }).eq("order_id", j.order_id).eq("queue_status", "done").is("rating", null).select("order_id").maybeSingle();
  if (!u) return refuse("Already rated.");
  await audit(actor, "jsky_buyer", "jsky_rate", j.order_id, null, { rating });
  return ok("Thanks!");
}
// requestRefund lama: belum ada slot non-bonus, bukan Wise, sekali per order.
async function buyerRefundRequest(p, actor) {
  const { j, order, verified, error } = await buyerLoad(p);
  if (error) return error;
  if (!verified) return refuse("Please verify with the contact used for this order.", 403);
  const reason = String(p.reason || "").trim().slice(0, 200);
  if (reason.length < 3) return refuse("Please tell us the reason.", 400);
  const slots = await slotsFor(j);
  const why = L.buyerRefundBlock({ order, j, slots });
  if (why) return refuse(why);
  const meta = { reason: redactText(reason)[0], bank: String(p.bank || "").trim().slice(0, 50) || null, account: String(p.account || "").trim().slice(0, 50) || null, refund_to: p.refund_to === "wallet" ? "wallet" : "bank", at: nowIso() };
  const { data: u } = await sb().from("jsky_orders").update({ complaint: "refund_request", refund_meta: meta }).eq("order_id", j.order_id).is("complaint", null).in("queue_status", ["waiting", "running"]).select("order_id").maybeSingle();
  if (!u) return refuse("The order just changed. Please reload and try again.");
  await audit(actor, "jsky_buyer", "jsky_refund_request", j.order_id, { complaint: null }, { complaint: "refund_request" });
  await side(alertOwner(`💸 <b>Permintaan refund Joki</b>\nOrder <code>${N.esc(order.order_code)}</code> — ${N.esc(j.product_label)}\nCek menu Joki › Refund.`, { title: "Permintaan refund Joki", orderCode: order.order_code }), "alert refund");
  return ok("Refund requested! Admin will review it and contact you.");
}
export const JOKI_BUYER_ACTIONS = {
  buyer_view: (p, a) => buyerView(p, a),
  buyer_rate: (p, a) => buyerRate(p, a),
  buyer_refund_request: (p, a) => buyerRefundRequest(p, a),
};

// ═══ ADMIN ACTIONS (/admin/action, action "jsky_*") ═══
export const JOKI_ADMIN_ACTIONS = {
  jsky_run_router: (_p, a) => runRouter(a),
  jsky_mark_paid_order: (p, a) => markOrderPaid(p, a),
  jsky_order_detail: (p) => adminOrderDetail(p),
  jsky_cancel: (p, a) => cancelOrder(p, a),
  jsky_refund_full: (p, a) => refundFull(p, a),
  jsky_refund_approve: (p, a) => refundFull(p, a, { action: "jsky_refund_approve", requireRequest: true }),
  jsky_refund_reject: (p, a) => refundReject(p, a),
  jsky_reassign: (p, a) => reassign(p, a),
  jsky_split: (p, a) => split(p, a),
  jsky_edit: (p, a) => editOrder(p, a),
  jsky_mark_done: async (p, a) => {
    const j = await loadJ(p.order_id);
    if (!j || !effectiveWorkerId(j)) return refuse("Order belum punya worker", 409);
    const w = await loadWorker(effectiveWorkerId(j));
    return markDone(w, p, a, "jsky_admin");
  },
  jsky_reveal_credentials: (p, a) => adminReveal(p, a),
  jsky_proof_delete_admin: (p, a) => adminProofDelete(p, a),
  jsky_payroll_detail: (p) => adminPayrollDetail(p),
  jsky_worker_create: (p, a) => workerCreate(p, a),
  jsky_worker_update: (p, a) => workerUpdate(p, a),
  jsky_worker_status: (p, a) => adminAsWorker(setWorkStatus, p, a),
  jsky_category_open: (p, a) => adminAsWorker(setCategoryOpen, p, a),
  jsky_worker_disable: (p, a) => workerDisable(p, a),
  jsky_worker_enable: (p, a) => workerEnable(p, a),
  jsky_worker_delete: (p, a) => workerDelete(p, a),
  jsky_whitelist_set: (p, a) => whitelistSet(p, a),
  jsky_resign_start: (p, a) => resignStart(p, a),
  jsky_resign_cancel: (p, a) => resignCancel(p, a),
  jsky_resign_preview: (p) => resignPreview(p),
  jsky_resign_migrate: (p, a) => resignMigrate(p, a),
  jsky_resign_finalize: (p, a) => resignFinalize(p, a),
  jsky_finance_add: (p, a) => financeAdd(p, a),
  jsky_finance_edit: (p, a) => financeEdit(p, a),
  jsky_finance_delete: (p, a) => financeDelete(p, a),
  jsky_finance_list: (p) => financeList(p),
  jsky_mark_month_paid: (p, a) => markMonthPaid(p, a),
  jsky_payroll: (p) => payroll(p),
  jsky_rate_set: (p, a) => rateSet(p, a),
  jsky_price_set: (p, a) => priceSet(p, a),
  jsky_price_add: (p, a) => priceAdd(p, a),
  jsky_rate_config_set: (p, a) => rateConfigSet(p, a),
  jsky_promo_add: (p, a) => promoAdd(p, a),
  jsky_promo_update: (p, a) => promoUpdate(p, a),
  jsky_promo_toggle: (p, a) => promoToggle(p, a),
  jsky_promo_delete: (p, a) => promoDelete(p, a),
  jsky_blacklist_add: (p, a) => blacklistAdd(p, a),
  jsky_blacklist_remove: (p, a) => blacklistRemove(p, a),
  jsky_setting_set: (p, a) => settingSet(p, a),
  jsky_check_consistency: () => checkConsistency(),
  jsky_shadow_sync: async (_p, a) => {
    const S = await import("./shadow.js");
    const r = await S.runShadowSync({ label: "admin", actor: a });
    return r.ok ? ok(r.message, r.data) : refuse(r.message, 502);
  },
  jsky_shadow_status: async () => ok("shadow", await (await import("./shadow.js")).shadowStatus(sb())),
};
// Mode bayangan: hanya baca + sinkron + whitelist login (pola heart SHADOW_ADMIN_ALLOWED).
export const JOKI_SHADOW_ADMIN_ALLOWED = new Set(["jsky_payroll", "jsky_payroll_detail", "jsky_order_detail", "jsky_finance_list", "jsky_resign_preview", "jsky_shadow_sync", "jsky_shadow_status", "jsky_whitelist_set"]);
