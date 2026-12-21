// ═══════════════════════════════════════════════════════════
// Heart (Sky) — aksi bersama untuk admin (/admin/action heart_*),
// worker (/worker/action) dan cron. Port logika Apps Script lama.
//
// Aturan:
// - Guard status atomik: setiap UPDATE memakai .eq()/.in() status yang
//   diharapkan; kiriman & koreksi lewat RPC Postgres (row lock).
// - Setiap mutasi menulis admin_audit_log dengan source heart_admin /
//   heart_worker / heart_cron.
// - Worker dicek ulang tiap request (role 'worker' + heart_workers.status
//   'active'); resigning/resigned/disabled ditolak (addendum #4).
// - Hasil: { status, ok, message, data? } (200/400/403/404/409).
// ═══════════════════════════════════════════════════════════

import { supabase } from "../supabase.js";
import * as L from "./logic.js";
import { withRequestClaim, outcomeUnknown } from "../request-claim.js";
import { withOnBehalf, actAsStatusRefusal } from "../act-as.js";
import { sendHeart, deleteHeartMessage, notifyHeartOwner, buildAssignMessage, buildDailyReminder, esc } from "./notify.js";

const ok = (message, data) => ({ status: 200, ok: true, message, data });
const refuse = (message, status = 409) => ({ status, ok: false, message });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s) => UUID_RE.test(String(s || ""));
const nowIso = () => new Date().toISOString();
const side = (p, label) => Promise.resolve(p).catch((e) => console.warn(`[heart] ${label} gagal:`, e?.message || e));

export { heartEnabled } from "./enabled.js";

// ── Settings (cache 60 dtk) ────────────────────────────────
let settingsCache = null;
let settingsAt = 0;
export async function getSettings(force = false) {
  if (!force && settingsCache && Date.now() - settingsAt < 60_000) return settingsCache;
  const { data } = await supabase.from("heart_settings").select("key, value");
  const s = {};
  for (const r of data || []) s[r.key] = r.value;
  settingsCache = {
    raw: s,
    resetHour: Number(s.reset_hour_wib ?? 15),
    instantDays: Number(s.instant_deadline_days ?? 3),
    specialDays: Number(s.special_deadline_days ?? 3),
    penalty: Number(s.late_penalty_per100 ?? 2000),
    testing: String(s.testing_mode) === "true",
    defaultPct: Number(s.default_worker_pct ?? 70),
  };
  settingsAt = Date.now();
  return settingsCache;
}
async function setSetting(key, value) {
  await supabase.from("heart_settings").upsert({ key, value: String(value), updated_at: nowIso() });
  settingsCache = null;
}
const deadlineDaysFor = (st, type) => (type === "special" ? st.specialDays : st.instantDays);

// ── Kunci single-instance cron (heart_cron_runs, PK job+periode) ──
// Insert dulu, baru kirim notif. Bentrok PK (23505) = periode ini sudah
// dikerjakan instance/restart lain → lewati. Error lain (mis. tabel belum
// ada) → fail-closed: tidak kirim, supaya notif tidak pernah dobel.
export async function claimCronRun(job, period, client = supabase) {
  const { error } = await client.from("heart_cron_runs").insert({ job, period: String(period) });
  if (!error) return { claimed: true };
  if (error.code === "23505" || /duplicate key/i.test(String(error.message))) return { claimed: false, reason: "sudah jalan" };
  return { claimed: false, reason: `kunci cron gagal: ${String(error.message).slice(0, 120)}`, error: true };
}

// ── Audit ──────────────────────────────────────────────────
async function audit(actor, source, action, orderId, before, after) {
  try {
    const { error } = await supabase.from("admin_audit_log").insert({
      admin_user_id: isUuid(actor?.user_id) ? actor.user_id : null,
      admin_label: actor?.label || source,
      source,
      action,
      order_id: isUuid(orderId) ? orderId : null,
      before: before ?? null,
      after: withOnBehalf(after, actor),
    });
    if (error) console.warn(`[heart] audit gagal (${action}):`, error.message);
  } catch (e) {
    console.warn(`[heart] audit gagal (${action}):`, e?.message || e);
  }
}

// ── Loader ─────────────────────────────────────────────────
const ORDER_COLS = "id, order_code, status, phone, email, product_id, product_name, product_price_idr, subtotal_idr, total_idr, admin_fee_idr, voucher_discount_idr, payment_meta, custom_data, created_at, paid_at";
// Log error Heart → tabel heart_error_logs (read-only di /admin/heart/errors).
// Best-effort: tidak pernah melempar; pesan dipotong & tanpa rahasia.
export async function logHeartError(source, action, orderId, err, detail = null) {
  try {
    const message = String(err?.message || err || "error")
      .replace(/(token|secret|pin|password)\s*[=:]\s*\S+/gi, "$1=***")
      .slice(0, 500);
    await supabase.from("heart_error_logs").insert({
      source: String(source || "?").slice(0, 40),
      action: action ? String(action).slice(0, 60) : null,
      order_id: isUuid(orderId) ? orderId : null,
      message,
      detail: detail && typeof detail === "object" ? detail : null,
    });
  } catch {}
}

async function loadOrder(id) {
  const { data } = await supabase.from("orders").select(ORDER_COLS).eq("id", id).maybeSingle();
  return data || null;
}
async function loadHeart(id) {
  const { data } = await supabase.from("heart_orders").select("*").eq("order_id", id).maybeSingle();
  return data || null;
}
async function loadWorkers() {
  const { data } = await supabase.from("heart_workers").select("*").order("sort_order").order("created_at");
  return data || [];
}
async function loadWorker(id) {
  if (!isUuid(id)) return null;
  const { data } = await supabase.from("heart_workers").select("*").eq("id", id).maybeSingle();
  return data || null;
}
async function workerLoad(type) {
  const { data } = await supabase
    .from("heart_orders")
    .select("worker_id")
    .eq("product_type", type)
    .in("queue_status", L.ACTIVE_QUEUE)
    .not("worker_id", "is", null);
  const load = {};
  for (const r of data || []) load[r.worker_id] = (load[r.worker_id] || 0) + 1;
  return load;
}
async function statusLog(workerId) {
  const { data } = await supabase.from("heart_worker_status_log").select("status, at").eq("worker_id", workerId).order("at");
  return data || [];
}
function productDaily(product) {
  try {
    const n = typeof product?.notes === "string" ? JSON.parse(product.notes) : product?.notes;
    return Number(n?.daily) || null;
  } catch {
    return null;
  }
}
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

// ── Worker auth (per request, addendum #4) ─────────────────
// readOnly = aksi baca (antrean/riwayat/upah): worker resigning BOLEH melihat datanya
// (mis. cek upah terakhir) tapi semua aksi tulis tetap ditolak.
export const RESIGNING_MSG = "Akun resigning — hanya bisa melihat, tidak bisa beraksi.";
export async function resolveWorker(userId, { readOnly = false } = {}) {
  if (!isUuid(userId)) return { error: refuse("unauthorized", 403) };
  const { data: role } = await supabase.from("user_roles").select("role").eq("user_id", userId).maybeSingle();
  if (role?.role !== "worker") return { error: refuse("Bukan worker", 403) };
  const { data: w } = await supabase.from("heart_workers").select("*").eq("user_id", userId).maybeSingle();
  if (!w) return { error: refuse("Worker tidak terdaftar", 403) };
  if (w.status === "resigning") return readOnly ? { worker: w } : { error: refuse(RESIGNING_MSG, 403) };
  if (w.status !== "active") return { error: refuse("Akun worker nonaktif", 403) };
  return { worker: w };
}

// Mode lihat / mode admin: pemanggil harus administrator (cek ulang di VPS); worker
// dimuat berdasarkan id. Baca: status apa pun (admin boleh melihat panel worker
// nonaktif/resign). Tulis (write=true, aksi atas nama worker): worker harus 'active'.
export async function resolveViewAsWorker(adminUserId, workerId, { write = false } = {}) {
  if (!isUuid(adminUserId) || !isUuid(workerId)) return { error: refuse("unauthorized", 403) };
  const { data: role } = await supabase.from("user_roles").select("role").eq("user_id", adminUserId).eq("role", "administrator").maybeSingle();
  if (!role) return { error: refuse("Bukan admin", 403) };
  const { data: w } = await supabase.from("heart_workers").select("*").eq("id", workerId).maybeSingle();
  if (!w) return { error: refuse("Worker tidak ditemukan", 404) };
  if (write) {
    const why = actAsStatusRefusal(w);
    if (why) return { error: refuse(why, 403) };
  }
  return { worker: w };
}
// Aksi worker yang TIDAK boleh dijalankan admin atas nama worker (Heart: tidak ada —
// semua aksi tulis diaudit dengan admin sebagai pelaku).
export const HEART_ADMIN_AS_BLOCKED = new Set();

// ── Selesai order ──────────────────────────────────────────
async function finishOrder(orderId, actor, source) {
  const { data: o } = await supabase
    .from("orders")
    .update({ status: "done", fulfilled_at: nowIso() })
    .eq("id", orderId)
    .in("status", ["paid", "fulfilling"])
    .select("id, status")
    .maybeSingle();
  if (o) await audit(actor, source, "heart_order_done", orderId, null, { status: "done" });
  side(runRouter({ label: "router" }), "router setelah selesai"); // lama: orderRouter dijalankan ulang
}
// Order heart sudah "done" tapi order web masih paid/fulfilling (VPS mati di antara RPC kiriman
// dan finishOrder) → selesaikan sekarang. Idempoten: order yang sudah done tidak disentuh.
async function ensureFinished(h, actor, source) {
  if (h?.queue_status !== "done") return false;
  const { data: o } = await supabase.from("orders").select("status").eq("id", h.order_id).maybeSingle();
  if (!o || !["paid", "fulfilling"].includes(o.status)) return false;
  await finishOrder(h.order_id, actor, source);
  return true;
}

// ═══ ROUTER (orderRouter + findWorker) ═════════════════════
async function notifyAssigned(worker, order, heart, kind, qtyOverride = null) {
  let prevCode = null;
  if (heart.reorder_of) {
    const { data } = await supabase.from("orders").select("order_code").eq("id", heart.reorder_of).maybeSingle();
    prevCode = data?.order_code || null;
  }
  const r = await sendHeart(worker.tg_chat_id, buildAssignMessage({ order, heart, kind, qtyOverride, prevCode }));
  if (r.ok && r.messageId) {
    await supabase.from("heart_orders").update({ worker_tg_chat_id: worker.tg_chat_id, worker_tg_message_id: r.messageId }).eq("order_id", heart.order_id);
  }
}

async function assignOne(h, order, workers, st, actor) {
  const type = h.product_type;
  let worker = null;
  let kind = "new";
  if (h.reorder_of) {
    const { data: prev } = await supabase.from("heart_orders").select("worker_id").eq("order_id", h.reorder_of).maybeSingle();
    const pw = workers.find((w) => w.id === prev?.worker_id);
    if (pw && pw.status === "active" && L.workerOpen(pw, type)) {
      worker = pw;
      kind = "reorder";
    }
  }
  if (!worker) {
    const load = await workerLoad(type);
    const last = Number(st.raw[`rr_last_${type}`] ?? -1);
    const r = L.findWorker(workers, type, load, Number.isFinite(last) ? last : -1);
    if (!r.worker) return { assigned: false };
    worker = r.worker;
    await setSetting(`rr_last_${type}`, r.nextIndex);
  }
  const { data: product } = order.product_id
    ? await supabase.from("products").select("notes, amount").eq("id", order.product_id).maybeSingle()
    : { data: null };
  const daily =
    type === "reguler" ? L.regulerDaily(h.qty, productDaily(product)) : type === "event" ? L.eventDaily(h.daily_limit || productDaily(product)) : null;
  const price = Number(order.subtotal_idr ?? order.product_price_idr ?? 0);
  const snap =
    h.worker_rate_snap != null
      ? Number(h.worker_rate_snap)
      : L.rateSnapshot({ mode: worker.rate_mode, pct: worker.rate_pct ?? st.defaultPct, priceIdr: price, rateQtyHeart: h.qty, per100: worker[`rate_${type}_100`] });
  const now = new Date();
  const patch = {
    worker_id: worker.id,
    worker_rate_snap: snap,
    assigned_at: now.toISOString(),
    queue_status: "running",
    daily_limit: daily ?? h.daily_limit,
  };
  if (type === "instant" || type === "special") patch.deadline_at = L.deadlineAt(now, deadlineDaysFor(st, type)).toISOString();
  const { data: upd } = await supabase
    .from("heart_orders")
    .update(patch)
    .eq("order_id", h.order_id)
    .eq("queue_status", "waiting")
    .is("worker_id", null)
    .or("complaint.is.null,complaint.not.like.refund_request*") // balapan dengan permintaan refund pembeli
    .select("*")
    .maybeSingle();
  if (!upd) return { assigned: false, raced: true };
  await supabase.from("orders").update({ status: "fulfilling", fulfilling_at: now.toISOString() }).eq("id", h.order_id).eq("status", "paid");
  await audit(actor, "heart_cron", "heart_assign", h.order_id, { queue_status: "waiting" }, { worker: worker.name, rate_snap: snap, kind });
  await side(notifyAssigned(worker, order, upd, kind), "notif worker");
  return { assigned: true, worker: worker.name };
}

let routerBusy = false;
export async function runRouter(actor = { label: "router" }) {
  if (routerBusy) return ok("router sedang jalan", { skipped: true });
  routerBusy = true;
  try {
    const st = await getSettings();
    const waiting = await pageAll(() =>
      supabase.from("heart_orders").select("*").eq("queue_status", "waiting").is("worker_id", null).order("created_at"),
    );
    if (!waiting.length) return ok("tidak ada antrean", { assigned: 0 });
    const ids = waiting.map((h) => h.order_id);
    const orders = {};
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await supabase.from("orders").select(ORDER_COLS).in("id", ids.slice(i, i + 200)).eq("status", "paid");
      for (const o of data || []) orders[o.id] = o;
    }
    const workers = await loadWorkers();
    let assigned = 0;
    const noWorker = [];
    for (const h of waiting) {
      const order = orders[h.order_id];
      if (!order) continue; // belum paid
      if (L.isFullRefundRequest(h.complaint)) continue; // pembeli minta refund penuh → tunggu keputusan admin
      if (h.product_type === "event" && h.event_start && new Date(h.event_start) > new Date()) {
        await supabase.from("heart_orders").update({ queue_status: "preorder" }).eq("order_id", h.order_id).eq("queue_status", "waiting");
        continue;
      }
      const r = await assignOne(h, order, workers, st, actor);
      if (r.assigned) assigned++;
      else if (!r.raced && !h.no_worker_alert_at) noWorker.push({ h, order });
    }
    if (noWorker.length) {
      const lines = noWorker.map(({ h, order }) => `• <code>${esc(order.order_code)}</code> ${esc(h.product_type)} x${h.qty}`);
      await side(notifyHeartOwner(`⚠️ <b>Belum ada worker tersedia</b>\n${lines.join("\n")}`), "alert no worker");
      await supabase.from("heart_orders").update({ no_worker_alert_at: nowIso() }).in("order_id", noWorker.map((x) => x.h.order_id));
    }
    return ok(`router: ${assigned} order di-assign`, { assigned, no_worker: noWorker.length });
  } finally {
    routerBusy = false;
  }
}

// releasePreOrders: preorder → waiting bila event_start ≤ now, lalu router.
export async function releasePreOrders(actor = { label: "cron" }) {
  const { data } = await supabase.from("heart_orders").select("order_id, queue_status, event_start").eq("queue_status", "preorder");
  const due = (data || []).filter((h) => L.isPreorderDue(h));
  for (const h of due) {
    const { data: u } = await supabase.from("heart_orders").update({ queue_status: "waiting" }).eq("order_id", h.order_id).eq("queue_status", "preorder").select("order_id").maybeSingle();
    if (u) await audit(actor, "heart_cron", "heart_release_preorder", h.order_id, { queue_status: "preorder" }, { queue_status: "waiting" });
  }
  if (due.length) await runRouter(actor);
  return ok(`${due.length} pre-order dilepas`, { released: due.length });
}

// autoExpireSpecial: instant/special lewat deadline (+ hari pause worker) → expired.
// Order tidak dibatalkan; worker masih bisa kirim (dengan penalti).
export async function autoExpire(actor = { label: "cron" }) {
  const st = await getSettings();
  const { data } = await supabase
    .from("heart_orders")
    .select("order_id, product_type, worker_id, assigned_at, created_at, queue_status")
    .in("product_type", ["instant", "special"])
    .eq("queue_status", "running");
  const logs = {};
  let n = 0;
  for (const h of data || []) {
    if (!h.worker_id) continue;
    logs[h.worker_id] ||= await statusLog(h.worker_id);
    const start = h.assigned_at || h.created_at;
    const pd = L.pausedDays(logs[h.worker_id], start, new Date());
    if (new Date() <= L.deadlineAt(start, deadlineDaysFor(st, h.product_type), pd)) continue;
    const { data: u } = await supabase.from("heart_orders").update({ queue_status: "expired" }).eq("order_id", h.order_id).eq("queue_status", "running").select("order_id").maybeSingle();
    if (u) {
      n++;
      await audit(actor, "heart_cron", "heart_expire", h.order_id, { queue_status: "running" }, { queue_status: "expired", paused_days: pd });
    }
  }
  return ok(`${n} order expired`, { expired: n });
}

// checkConsistency → alert owner.
export async function checkConsistency() {
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const open = await pageAll(() => supabase.from("heart_orders").select("*").in("queue_status", ["running", "paused", "expired", "waiting"]));
  const recentDone = await pageAll(() => supabase.from("heart_orders").select("*").eq("queue_status", "done").gte("updated_at", since));
  const all = [...open, ...recentDone];
  const workers = Object.fromEntries((await loadWorkers()).map((w) => [w.id, w]));
  const sums = {};
  const ids = all.map((h) => h.order_id);
  for (let i = 0; i < ids.length; i += 200) {
    const rows = await pageAll(() => supabase.from("heart_deliveries").select("order_id, amount").in("order_id", ids.slice(i, i + 200)));
    for (const r of rows) sums[r.order_id] = (sums[r.order_id] || 0) + Number(r.amount);
  }
  const issues = [];
  for (const h of all) {
    // Order hasil migrasi Tahap D: Σkiriman lama tidak selalu = sent lama → pakai sent_offset.
    const off = Number(h.legacy_raw?.sent_offset) || 0;
    const list = L.consistencyIssues(h, h.source === "migrated" ? null : (sums[h.order_id] || 0) + off, workers[h.worker_id]?.status);
    if (list.length) issues.push({ order_id: h.order_id, legacy: h.legacy_record_id, issues: list });
  }
  if (issues.length) {
    const lines = issues.slice(0, 30).map((x) => `• ${esc(x.legacy || x.order_id.slice(0, 8))}: ${esc(x.issues.join("; "))}`);
    await side(notifyHeartOwner(`🔍 <b>Cek konsistensi Heart</b> — ${issues.length} masalah\n${lines.join("\n")}`), "alert konsistensi");
  }
  return ok(`${issues.length} masalah`, { issues });
}

// Pengingat harian setelah reset (15:05 WIB).
export async function dailyReminder(now = new Date()) {
  const st = await getSettings();
  const lock = await claimCronRun("daily_reminder", L.skyDay(now, st.resetHour));
  if (!lock.claimed) {
    if (lock.error) throw new Error(lock.reason);
    return ok(`pengingat dilewati (${lock.reason})`);
  }
  const workers = (await loadWorkers()).filter((w) => w.status === "active" && w.tg_chat_id);
  let sent = 0;
  for (const w of workers) {
    const { data } = await supabase
      .from("heart_orders")
      .select("order_id, qty, sent, daily_limit, last_delivery_at, customer_name, bot_added")
      .eq("worker_id", w.id)
      .in("product_type", ["reguler", "event"])
      .eq("queue_status", "running");
    // Bot sudah di-add + jatah hari ini belum dikirim → kirim. Bot BELUM di-add → ikut
    // diingatkan (keputusan owner 15/12: tanpa tunggu 24 jam), karena kiriman harian baru
    // bisa jalan setelah bot di-add.
    const rows = data || [];
    const due = rows.filter((h) => h.bot_added && L.canSendToday(h.last_delivery_at, new Date(), st.resetHour));
    const needBot = rows.filter((h) => !h.bot_added);
    if (!due.length && !needBot.length) continue;
    const { data: os } = await supabase.from("orders").select("id, order_code").in("id", [...due, ...needBot].map((h) => h.order_id));
    const code = Object.fromEntries((os || []).map((o) => [o.id, o.order_code]));
    const items = due.map((h) => ({ order_code: code[h.order_id] || h.order_id.slice(0, 8), customer_name: h.customer_name, sent: h.sent, qty: h.qty, daily: Math.min(h.daily_limit || 0, h.qty - h.sent) }));
    const addBot = needBot.map((h) => ({ order_code: code[h.order_id] || h.order_id.slice(0, 8), customer_name: h.customer_name, qty: h.qty }));
    await side(sendHeart(w.tg_chat_id, buildDailyReminder(w.name, items, addBot)), "reminder");
    sent++;
  }
  return ok(`pengingat ke ${sent} worker`);
}

// ═══ KIRIM (sendInstant/SpecialHearts, sendAllReguler/EventDay) ════
async function recordDelivery({ h, worker, amount, actor, source, requireBefore = null, expectedSent = null, clientReq = null }) {
  const st = await getSettings();
  let rate = Number(h.worker_rate_snap) || 0;
  let late = false;
  if (h.product_type === "instant" || h.product_type === "special") {
    const logs = await statusLog(worker.id);
    const start = h.assigned_at || h.created_at;
    const pd = L.pausedDays(logs, start, new Date());
    ({ rate, late } = L.effectiveRate({ productType: h.product_type, rate, deliveredAt: new Date(), startedAt: start, deadlineDays: deadlineDaysFor(st, h.product_type), paused: pd, penaltyPer100: st.penalty }));
  }
  // Order lama bertipe Migrated: kiriman tidak dibayar (sama sistem lama & payrollMonthly).
  rate = L.deliveryRateFor(h, rate);
  const args = {
    p_order: h.order_id,
    p_worker: worker.id,
    p_amount: Math.floor(Number(amount)),
    p_rate: rate,
    p_late: late,
    p_sky_day: L.skyDay(new Date(), st.resetHour),
    p_bot: h.bot_number || null,
    p_by: isUuid(actor?.user_id) ? actor.user_id : null,
    p_require_can_send_before: requireBefore,
  };
  // Pengaman idempoten (migrasi 2026121402). Hanya dikirim bila ada, supaya kirim harian
  // tetap memanggil tanda tangan lama.
  if (expectedSent != null) args.p_expected_sent = expectedSent;
  if (clientReq) args.p_client_req = clientReq;
  let { data, error } = await supabase.rpc("heart_record_delivery", args);
  if (error && (expectedSent != null || clientReq) && isMissingRpcSignature(error)) {
    // Migrasi 2026121402 belum di-apply → tetap bisa kirim (perilaku lama), catat peringatan.
    console.warn("[heart] heart_record_delivery tanpa pengaman idempoten — apply migrasi 2026121402");
    delete args.p_expected_sent;
    delete args.p_client_req;
    ({ data, error } = await supabase.rpc("heart_record_delivery", args));
  }
  if (error) return { ok: false, message: `Gagal mencatat: ${String(error.message).slice(0, 160)}` };
  if (data?.code === "duplicate") {
    // Permintaan yang sama sudah tercatat (klik ulang / 2 tab / ulang setelah timeout).
    // Kiriman pertama mungkin terputus sebelum finishOrder → pastikan order web ikut selesai.
    const done = !!data.done || (Number(data.qty) > 0 && Number(data.sent) >= Number(data.qty));
    if (done) await ensureFinished({ order_id: h.order_id, queue_status: "done" }, actor, source);
    return { ok: true, duplicate: true, amount: Number(data.amount) || 0, sent: data.sent, qty: data.qty, done, rate, late };
  }
  if (!data?.ok) {
    if (data?.code === "bad_status" && data.queue_status === "done") await ensureFinished({ order_id: h.order_id, queue_status: "done" }, actor, source);
    return { ok: false, code: data?.code, message: deliveryRefusal(data) };
  }
  await audit(actor, source, "heart_delivery", h.order_id, { sent: h.sent }, { sent: data.sent, amount: data.amount, rate, late });
  if (data.done) await finishOrder(h.order_id, actor, source);
  return { ok: true, ...data, rate, late };
}
function deliveryRefusal(d) {
  return (
    {
      not_found: "Order tidak ditemukan",
      not_yours: "Bukan order milikmu.",
      bad_status: `Status antrean ${d?.queue_status || "?"} — tidak bisa kirim.`,
      already_today: "Sudah dikirim hari Sky ini (reset 15:00 WIB).",
      nothing_left: "Tidak ada sisa heart.",
      stale_sent: `Jumlah sudah berubah (sekarang ${d?.sent ?? "?"}/${d?.qty ?? "?"}) — muat ulang dulu sebelum kirim lagi.`,
    }[d?.code] || "Ditolak"
  );
}
// PostgREST: fungsi dengan argumen bernama tsb tidak ada (migrasi belum di-apply).
export function isMissingRpcSignature(error) {
  return error?.code === "PGRST202" || /could not find the function|function .* does not exist/i.test(String(error?.message || ""));
}
const passesTestingFilter = (st, h) => !st.testing || String(h.customer_name || "").toLowerCase().startsWith("test");

function workerCanAct(w) {
  if (w.status === "resigning") return "Akun resigning — tidak bisa beraksi.";
  if (w.status !== "active") return "Akun worker nonaktif.";
  return null;
}

async function sendHearts(worker, p, actor, source, { testingFilter = true } = {}) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  if (worker.work_status !== "running") return refuse(`Status kamu ${worker.work_status} — ubah ke running dulu.`);
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (h.product_type !== "instant" && h.product_type !== "special") return refuse("Hanya Instant/Special", 400);
  if (h.worker_id !== worker.id) return refuse("Bukan order milikmu.", 403);
  await ensureFinished(h, actor, source); // ulang setelah VPS terputus: order web ikut diselesaikan
  const st = await getSettings();
  if (testingFilter && !passesTestingFilter(st, h)) return refuse("Mode testing: hanya order test.");
  const amount = Math.floor(Number(p.amount));
  if (!(amount > 0)) return refuse("Jumlah tidak valid", 400);
  // Pengaman kirim dobel: expected_sent = nilai "terkirim" yang dilihat di panel,
  // client_req_id = id unik per klik (dipakai ulang saat mengulang permintaan yang sama).
  let expectedSent = null;
  if (p.expected_sent != null && p.expected_sent !== "") {
    expectedSent = Number(p.expected_sent);
    if (!Number.isInteger(expectedSent) || expectedSent < 0) return refuse("expected_sent tidak valid", 400);
    if (expectedSent !== Number(h.sent)) return refuse(deliveryRefusal({ code: "stale_sent", sent: h.sent, qty: h.qty }));
  }
  let clientReq = null;
  if (p.client_req_id != null && p.client_req_id !== "") {
    if (!isUuid(p.client_req_id)) return refuse("client_req_id tidak valid", 400);
    clientReq = String(p.client_req_id).toLowerCase();
  }
  const r = await recordDelivery({ h, worker, amount, actor, source, expectedSent, clientReq });
  if (r.ok && r.duplicate) return ok(`Sudah tercatat sebelumnya (${r.sent}/${r.qty}) — tidak dicatat dua kali.`, r);
  return r.ok ? ok(r.done ? "Selesai ✅" : `Terkirim ${r.amount} (${r.sent}/${r.qty})`, r) : refuse(r.message);
}

async function sendToday(worker, p, actor, source, { testingFilter = true } = {}) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const st = await getSettings();
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (h.product_type !== "reguler" && h.product_type !== "event") return refuse("Hanya Reguler/Event", 400);
  if (h.worker_id !== worker.id) return refuse("Bukan order milikmu.", 403);
  await ensureFinished(h, actor, source);
  if (!h.bot_added) return refuse("Bot belum di-add.");
  if (h.queue_status === "paused") return refuse("Order di-pause.");
  if (testingFilter && !passesTestingFilter(st, h)) return refuse("Mode testing: hanya order test.");
  if (!L.canSendToday(h.last_delivery_at, new Date(), st.resetHour)) return refuse("Sudah dikirim hari Sky ini (reset 15:00 WIB).");
  const amount = Math.min(Number(h.daily_limit) || 0, h.qty - h.sent);
  if (amount <= 0) return refuse("Tidak ada sisa / daily limit 0.");
  const r = await recordDelivery({ h, worker, amount, actor, source, requireBefore: L.skyDayStart(new Date(), st.resetHour).toISOString() });
  return r.ok ? ok(r.done ? "Selesai ✅" : `Terkirim ${r.amount} (${r.sent}/${r.qty})`, r) : refuse(r.message);
}

// sendAllReguler / sendAllEventDay: sekali per hari Sky per worker (kecuali testing).
async function sendAll(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const kind = p.kind === "event" ? "event" : "reguler";
  const st = await getSettings();
  const day = L.skyDay(new Date(), st.resetHour);
  // Klaim kuota atomik: PK (worker, kind, sky_day) — klik ganda / request paralel
  // hanya satu yang lolos. Testing mode tanpa batas (seperti lama).
  let claimed = false;
  if (!st.testing) {
    const { error: claimErr } = await supabase.from("heart_sendall_claims").insert({ worker_id: worker.id, kind, sky_day: day });
    if (claimErr) {
      if (claimErr.code === "23505") return refuse(`Kirim semua ${kind} sudah dipakai hari Sky ini.`);
      return refuse(`Gagal klaim Send All: ${String(claimErr.message).slice(0, 120)}`);
    }
    claimed = true;
  }
  const { data } = await supabase
    .from("heart_orders")
    .select("*")
    .eq("worker_id", worker.id)
    .eq("product_type", kind)
    .eq("queue_status", "running")
    .eq("bot_added", true);
  const results = [];
  let total = 0;
  for (const h of data || []) {
    if (!passesTestingFilter(st, h)) continue;
    if (!L.canSendToday(h.last_delivery_at, new Date(), st.resetHour)) continue;
    const amount = Math.min(Number(h.daily_limit) || 0, h.qty - h.sent);
    if (amount <= 0) continue;
    const r = await recordDelivery({ h, worker, amount, actor, source, requireBefore: L.skyDayStart(new Date(), st.resetHour).toISOString() });
    results.push({ order_id: h.order_id, ok: r.ok, amount: r.amount || 0, message: r.ok ? undefined : r.message });
    if (r.ok) total += r.amount;
  }
  const sentCount = results.filter((r) => r.ok).length;
  // Tidak ada yang terkirim (belum ada jatah / semua ditolak) → kuota hari ini dilepas lagi,
  // supaya "Kirim semua" masih bisa dipakai setelah order siap.
  if (claimed && sentCount === 0) {
    const { error: relErr } = await supabase.from("heart_sendall_claims").delete().eq("worker_id", worker.id).eq("kind", kind).eq("sky_day", day);
    if (relErr) console.warn("[heart] lepas klaim Send All gagal:", relErr.message);
    return ok(`Kirim semua ${kind}: tidak ada order yang terkirim — kuota hari ini belum terpakai.`, { results, total, released: !relErr });
  }
  return ok(`Kirim semua ${kind}: ${sentCount} order, ${total} heart`, { results, total });
}

async function markBotAdded(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (h.product_type !== "reguler" && h.product_type !== "event") return refuse("Hanya Reguler/Event", 400);
  if (h.worker_id !== worker.id) return refuse("Bukan order milikmu.", 403);
  const bot = String(p.bot_number || "").trim().slice(0, 100);
  if (!bot) return refuse("❌ Nomor bot wajib diisi (mis. 1, atau 1-25).", 400);
  const cnt = L.countBots(bot);
  if (cnt < 1) return refuse("❌ Nomor bot harus berisi angka (mis. 1, 2, atau 1-25).", 400);
  if (h.product_type === "reguler") {
    const max = L.maxRegulerBots(h.daily_limit);
    if (cnt > max) return refuse(`❌ Maksimal ${max} slot bot untuk paket ${h.daily_limit} (qty ${h.qty}). Isian kamu: ${cnt} slot bot.`, 400);
  }
  const { data: u } = await supabase
    .from("heart_orders")
    .update({ bot_added: true, bot_added_at: nowIso(), bot_number: bot, queue_status: "running" })
    .eq("order_id", h.order_id)
    .eq("worker_id", worker.id)
    .in("queue_status", ["running", "expired"])
    .select("order_id")
    .maybeSingle();
  if (!u) return refuse(`Status ${h.queue_status} — tidak bisa.`);
  await audit(actor, source, "heart_bot_added", h.order_id, { bot_number: h.bot_number }, { bot_number: bot });
  return ok(`Bot #${bot} tersimpan.`);
}

async function togglePause(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (h.worker_id !== worker.id) return refuse("Bukan milikmu.", 403);
  if (h.product_type !== "reguler" && h.product_type !== "event") return refuse("Hanya Reguler/Event", 400);
  const from = h.queue_status;
  const to = from === "paused" ? "running" : from === "running" ? "paused" : null;
  if (!to) return refuse(`Status ${from} — tidak bisa di-pause.`);
  // Panel mengirim arah yang dimaksud (to = "running" | "paused"): layar basi / dua tab tidak
  // membalik arah (mau melanjutkan malah mem-pause). Panel lama tidak mengirim → perilaku lama.
  if ((p.to === "running" || p.to === "paused") && p.to !== to) return refuse(to === "paused" ? "Order ini sudah berjalan — muat ulang." : "Order ini sudah dijeda — muat ulang.");
  const { data: u } = await supabase.from("heart_orders").update({ queue_status: to }).eq("order_id", h.order_id).eq("queue_status", from).select("order_id").maybeSingle();
  if (!u) return refuse("Status berubah, coba lagi.");
  await audit(actor, source, "heart_pause_toggle", h.order_id, { queue_status: from }, { queue_status: to });
  return ok(to === "paused" ? "Order di-pause (tidak ikut Kirim semua)" : "Order dilanjutkan", { paused: to === "paused" });
}

// setWorkerStatus (+ pauseAllRegulerForBanwave)
const WORK_STATUS_ID = { running: "Running", banwave: "Banwave", update: "Update game", holiday: "Libur" };
async function setWorkStatus(worker, p, actor, source) {
  const status = String(p.status || "").toLowerCase();
  if (!["running", "banwave", "update", "holiday"].includes(status)) return refuse("Status tidak valid.", 400);
  const note = p.note ? String(p.note).slice(0, 200) : null;
  const prev = worker.work_status;
  const prevNote = worker.work_note ?? null;
  const { error: upErr } = await supabase.from("heart_workers").update({ work_status: status, work_note: note }).eq("id", worker.id);
  if (upErr) return refuse(`Status gagal disimpan: ${String(upErr.message).slice(0, 160)}`);
  const { error: logErr } = await supabase.from("heart_worker_status_log").insert({ worker_id: worker.id, status, note, created_by: isUuid(actor?.user_id) ? actor.user_id : null });
  if (logErr) {
    // Log status dipakai hitungan telat (pausedDays) → tanpa log, status dikembalikan.
    const { error: backErr } = await supabase.from("heart_workers").update({ work_status: prev, work_note: prevNote }).eq("id", worker.id);
    if (backErr) console.warn("[heart] set_status: gagal mengembalikan status:", backErr.message);
    return refuse(`Status gagal disimpan (log): ${String(logErr.message).slice(0, 160)} — coba lagi.`);
  }
  let paused = [];
  // Pause + kabar owner HANYA saat masuk banwave; mengubah catatan ketika sudah banwave tidak
  // mem-pause ulang order yang sudah dilanjutkan worker dan tidak mengirim notif lagi.
  if (L.entersBanwave(prev, status)) {
    const { data, error: pauseErr } = await supabase
      .from("heart_orders")
      .update({ queue_status: "paused" })
      .eq("worker_id", worker.id)
      .eq("product_type", "reguler")
      .eq("queue_status", "running")
      .eq("bot_added", true)
      .select("order_id, customer_name, contact, qty, sent, bot_number");
    if (pauseErr) console.warn("[heart] set_status: pause banwave gagal:", pauseErr.message);
    paused = data || [];
    if (paused.length) {
      const lines = paused.map((o) => `• ${esc(o.customer_name || "-")} (${esc(o.contact || "-")}) sisa ${o.qty - o.sent}, bot ${esc(o.bot_number || "-")}`);
      await side(notifyHeartOwner(`🚨 <b>Banwave ${esc(worker.name)}</b> — ${paused.length} order reguler di-pause\n${lines.join("\n")}`), "notif banwave");
    }
  }
  // Order yang dijeda TIDAK dilanjutkan otomatis: saat kembali Running worker diberi tahu jumlahnya.
  let stillPaused = 0;
  if (status === "running" && prev !== "running") {
    const { count } = await supabase.from("heart_orders").select("order_id", { count: "exact", head: true }).eq("worker_id", worker.id).eq("queue_status", "paused");
    stillPaused = Number(count) || 0;
  }
  await audit(actor, source, "heart_work_status", null, { worker: worker.name, status: prev }, { worker: worker.name, status, note, auto_paused: paused.length });
  return ok(
    `${worker.name}: status ${WORK_STATUS_ID[status] || status}${paused.length ? ` (${paused.length} order otomatis di-pause)` : ""}${stillPaused ? ` — ${stillPaused} order masih dijeda${source === "heart_worker" ? ", lanjutkan di tab Order" : " (dilanjutkan worker sendiri)"}` : ""}`,
    { auto_paused: paused.length, still_paused: stillPaused },
  );
}

// Worker hanya boleh mengoreksi kirimannya sendiri yang ≤ 7 hari, pada order yang masih
// ia pegang (termasuk yang sudah selesai) dan tidak dibatalkan. Di luar itu → admin (heart_adjust_delivery tanpa batas ini).
export const WORKER_ADJUST_MAX_DAYS = 7;
export function workerAdjustGuard(d, h, worker, now = new Date()) {
  if (!d || d.worker_id !== worker.id) return { ok: false, status: 403, message: "Bukan milikmu." };
  const at = Date.parse(d.delivered_at);
  if (!Number.isFinite(at) || now.getTime() - at > WORKER_ADJUST_MAX_DAYS * 864e5) {
    return { ok: false, status: 409, message: `Kiriman lebih dari ${WORKER_ADJUST_MAX_DAYS} hari — minta admin untuk mengoreksi.` };
  }
  if (!h || h.worker_id !== worker.id) return { ok: false, status: 409, message: "Order ini sudah tidak kamu pegang — minta admin untuk mengoreksi." };
  // Order "done" BOLEH dikoreksi (kasus utama: kiriman terakhir menutup order lalu pembeli lapor
  // kurang → RPC membuka lagi order). Hanya order dibatalkan yang wajib lewat admin.
  if (h.queue_status === "cancelled") return { ok: false, status: 409, message: "Order sudah dibatalkan — minta admin untuk mengoreksi." };
  return { ok: true };
}

async function adjustDelivery(worker, p, actor, source) {
  if (worker) {
    const lock = workerCanAct(worker);
    if (lock) return refuse(lock, 403);
  }
  const id = Number(p.delivery_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("delivery_id tidak valid", 400);
  const { data: d } = await supabase.from("heart_deliveries").select("id, worker_id, order_id, status, delivered_at").eq("id", id).maybeSingle();
  if (!d || d.status !== "sent") return refuse("Log tidak ditemukan", 404);
  if (worker) {
    if (d.worker_id !== worker.id) return refuse("Bukan milikmu.", 403);
    const g = workerAdjustGuard(d, await loadHeart(d.order_id), worker);
    if (!g.ok) return refuse(g.message, g.status);
  }
  const actual = Math.floor(Number(p.actual));
  if (!Number.isFinite(actual) || actual < 0) return refuse("Jumlah aktual tidak valid", 400);
  const { data, error } = await supabase.rpc("heart_adjust_delivery", { p_delivery: id, p_actual: actual, p_reason: String(p.reason || "Partial Received").slice(0, 200), p_by: isUuid(actor?.user_id) ? actor.user_id : null });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) return refuse(data?.code === "actual_must_be_less" ? `Aktual harus < ${data.current}` : "Ditolak");
  if (data.reopened) await supabase.from("orders").update({ status: "fulfilling", fulfilled_at: null }).eq("id", d.order_id).eq("status", "done");
  await audit(actor, source, "heart_adjust_delivery", d.order_id, { delivery_id: id }, { actual, diff: data.diff, sent: data.sent });
  return ok(`Dikoreksi: −${data.diff} heart (${data.sent}/${data.qty})`, data);
}

// ═══ WORKER: baca data sendiri (Tahap B) ════════════════════
// Semua query difilter worker_id = worker yang sudah diverifikasi resolveWorker.
// Kolom dibatasi (L.workerOrderView) — tanpa harga jual/total/laba.
async function orderMeta(ids) {
  const out = {};
  const uniq = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 200) {
    // Email pembeli TIDAK dikirim ke worker (cukup WA/kontak).
    const { data } = await supabase.from("orders").select("id, order_code, phone").in("id", uniq.slice(i, i + 200));
    for (const o of data || []) out[o.id] = o;
  }
  return out;
}
// Kode order sebelumnya untuk order reorder (kode web; fallback ID lama).
async function prevCodes(rows) {
  const ids = [...new Set((rows || []).map((h) => h.reorder_of).filter(Boolean))];
  const out = {};
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data } = await supabase.from("orders").select("id, order_code").in("id", chunk);
    for (const o of data || []) if (o.order_code) out[o.id] = o.order_code;
    const missing = chunk.filter((id) => !out[id]);
    if (missing.length) {
      const { data: hs } = await supabase.from("heart_orders").select("order_id, legacy_record_id").in("order_id", missing);
      for (const x of hs || []) if (x.legacy_record_id) out[x.order_id] = x.legacy_record_id;
    }
  }
  return out;
}
function workerSelf(w) {
  return {
    name: w.name,
    status: w.status,
    work_status: w.work_status,
    work_note: w.work_note || null,
    open: { instant: w.open_instant, special: w.open_special, reguler: w.open_reguler, event: w.open_event },
    limit: { instant: w.limit_instant, special: w.limit_special, reguler: w.limit_reguler },
    telegram_linked: !!w.tg_chat_id,
    wa_group_url: w.wa_group_url || null,
  };
}
// Worker hanya melihat mode bayangan on/off + waktu sinkron sukses terakhir; error mentah
// sinkron (pesan DB/sheet) hanya untuk admin (heart_shadow_status).
export function workerShadowView(s) {
  return s?.on ? { on: true, last_ok_at: s.last_ok_at || null } : { on: false };
}
async function workerMe(worker) {
  const st = await getSettings();
  const now = new Date();
  return ok("me", {
    worker: workerSelf(worker),
    sky_day: L.skyDay(now, st.resetHour),
    reset_hour_wib: st.resetHour,
    next_reset_at: L.nextResetAt(now, st.resetHour).toISOString(),
    testing: st.testing,
    server_time: now.toISOString(),
    shadow: workerShadowView(await (await import("./shadow.js")).shadowStatus(supabase)),
  });
}
async function workerQueue(worker) {
  const st = await getSettings();
  const { data, error } = await supabase
    .from("heart_orders")
    .select("*")
    .eq("worker_id", worker.id)
    .in("queue_status", L.WORKER_QUEUE_STATUSES)
    .order("assigned_at", { ascending: true, nullsFirst: false });
  if (error) return refuse(`Gagal memuat: ${String(error.message).slice(0, 120)}`, 500);
  const meta = await orderMeta((data || []).map((h) => h.order_id));
  const prev = await prevCodes(data);
  const now = new Date();
  const orders = (data || []).map((h) => L.workerOrderView(h, meta[h.order_id], now, st.resetHour, { prevCode: prev[h.reorder_of] }));
  return ok("queue", { orders, sky_day: L.skyDay(now, st.resetHour), next_reset_at: L.nextResetAt(now, st.resetHour).toISOString(), testing: st.testing });
}
async function ownHeart(worker, orderId) {
  if (!isUuid(orderId)) return { error: refuse("order_id tidak valid", 400) };
  const h = await loadHeart(orderId);
  // Order milik worker lain / tidak ada → jawaban sama (tidak bocor keberadaan).
  if (!h || h.worker_id !== worker.id) return { error: refuse("Order tidak ditemukan", 404) };
  return { h };
}
async function workerOrderDetail(worker, p) {
  const { h, error } = await ownHeart(worker, p.order_id);
  if (error) return error;
  const st = await getSettings();
  const meta = await orderMeta([h.order_id]);
  const { data: dels } = await supabase
    .from("heart_deliveries")
    .select("id, delivered_at, sky_day, amount, status, reason, late, bot_number, adjusts_id")
    .eq("order_id", h.order_id)
    .eq("worker_id", worker.id)
    .order("delivered_at", { ascending: false })
    .limit(200);
  // Koreksi boleh berulang selama jumlah efektif (kirim + koreksinya) > 0 (sesuai RPC).
  const adj = {};
  for (const d of dels || []) if (d.adjusts_id) adj[d.adjusts_id] = (adj[d.adjusts_id] || 0) + Number(d.amount);
  const deliveries = (dels || []).map((d) => {
    const effective = d.status === "sent" ? Number(d.amount) + (adj[d.id] || 0) : null;
    return { ...d, tambal: L.isTambalDelivery(d), effective, adjustable: d.status === "sent" && effective > 0 && workerAdjustGuard(d.worker_id ? d : { ...d, worker_id: worker.id }, h, worker).ok };
  });
  const prev = await prevCodes([h]);
  return ok("detail", { order: L.workerOrderView(h, meta[h.order_id], new Date(), st.resetHour, { prevCode: prev[h.reorder_of] }), deliveries });
}
// Order selesai milik worker (tab Selesai): terbaru dulu, cari nama/kode/ID lama, paginasi offset.
async function workerCompleted(worker, p) {
  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 100);
  const offset = Math.max(0, Math.floor(Number(p.offset) || 0));
  const needle = String(p.q ?? "").trim().toLowerCase().slice(0, 80);
  const rows = await pageAll(() =>
    supabase.from("heart_orders").select("order_id, legacy_record_id, product_type, qty, customer_name, rating, feedback, completed_at, reorder_of, split_history, worker_id").eq("worker_id", worker.id).eq("queue_status", "done").order("order_id"),
  );
  rows.sort((a, b) => String(b.completed_at || "").localeCompare(String(a.completed_at || "")));
  let list = rows;
  let meta = {};
  if (needle) {
    meta = await orderMeta(rows.map((h) => h.order_id));
    list = rows.filter((h) => [meta[h.order_id]?.order_code, h.legacy_record_id, h.customer_name].some((x) => String(x || "").toLowerCase().includes(needle)));
  }
  const page = list.slice(offset, offset + limit);
  if (!needle) meta = await orderMeta(page.map((h) => h.order_id));
  const prev = await prevCodes(page);
  return ok("history", {
    total: list.length,
    next_offset: offset + page.length < list.length ? offset + page.length : null,
    rows: page.map((h) => ({
      order_id: h.order_id,
      order_code: meta[h.order_id]?.order_code || String(h.order_id).slice(0, 8).toUpperCase(),
      legacy_record_id: h.legacy_record_id || null,
      customer_name: h.customer_name || null,
      product_type: h.product_type,
      qty: Number(h.qty) || 0,
      rating: h.rating ?? null,
      feedback: h.feedback || null,
      completed_at: h.completed_at || null,
      is_reorder: !!h.reorder_of,
      reorder_code: h.reorder_of ? prev[h.reorder_of] || null : null,
      ...L.workerSplitInfo(h),
    })),
  });
}
async function workerHistory(worker, p) {
  if (p.view === "orders") return workerCompleted(worker, p);
  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 100);
  let q = supabase
    .from("heart_deliveries")
    .select("id, order_id, delivered_at, sky_day, amount, status, product_type, late, wage_idr, reason")
    .eq("worker_id", worker.id)
    .order("id", { ascending: false })
    .limit(limit);
  const before = Number(p.before);
  if (Number.isInteger(before) && before > 0) q = q.lt("id", before);
  const { data, error } = await q;
  if (error) return refuse(`Gagal memuat: ${String(error.message).slice(0, 120)}`, 500);
  const meta = await orderMeta((data || []).map((d) => d.order_id));
  // Upah = aturan payroll (order Migrated tidak dibayar, kumulatif ≤ qty), bukan wage_idr mentah.
  const eff = new Map();
  const ordIds = [...new Set((data || []).map((d) => d.order_id))];
  if (ordIds.length) for (const r of L.applyPayrollRules(await payrollDeliveryRows(worker.id, ordIds))) eff.set(r.id, r.wage_eff);
  const rows = (data || []).map((d) => ({
    id: d.id,
    order_id: d.order_id,
    order_code: meta[d.order_id]?.order_code || String(d.order_id).slice(0, 8).toUpperCase(),
    delivered_at: d.delivered_at,
    sky_day: d.sky_day,
    amount: d.amount,
    status: d.status,
    product_type: d.product_type,
    late: d.late,
    wage_idr: Math.round(eff.has(d.id) ? eff.get(d.id) : Number(d.wage_idr) || 0),
    reason: d.reason || null,
    tambal: L.isTambalDelivery(d),
  }));
  return ok("history", { rows, next_before: rows.length === limit ? rows[rows.length - 1].id : null });
}
async function workerRatings(worker) {
  const rows = await pageAll(() =>
    supabase.from("heart_orders").select("order_id, product_type, qty, rating, feedback, rated_at").eq("worker_id", worker.id).not("rating", "is", null).order("rated_at", { ascending: false, nullsFirst: false }),
  );
  const meta = await orderMeta(rows.slice(0, 100).map((r) => r.order_id));
  return ok("ratings", {
    summary: L.ratingSummary(rows),
    recent: rows.slice(0, 100).map((r) => ({ order_code: meta[r.order_id]?.order_code || String(r.order_id).slice(0, 8).toUpperCase(), product_type: r.product_type, qty: r.qty, rating: r.rating, feedback: r.feedback || null, rated_at: r.rated_at })),
  });
}
// Rincian upah satu bulan: kiriman (per order) + bonus/potongan/pembayaran. Tanpa harga jual.
// admin = true → catatan asli; worker → nama worker lain di catatan disamarkan ("Worker lain").
async function workerPayrollDetail(worker, p, { admin = false } = {}) {
  const month = /^\d{4}-\d{2}$/.test(String(p.month || "")) ? String(p.month) : L.monthKeyWib(new Date());
  // Satu set baris untuk ringkasan DAN rincian → angka per order = angka payrollMonthly
  // (order Migrated dilewati, kumulatif ≤ qty dipotong).
  const allRows = await payrollDeliveryRows(worker.id);
  const adjAll = await pageAll(() => supabase.from("heart_payroll_adjustments").select("month, kind, amount_idr").eq("worker_id", worker.id));
  const months = L.payrollMonthly(allRows, adjAll);
  const summary = months.find((x) => x.monthKey === month) || null;
  const dels = L.applyPayrollRules(allRows).filter((d) => d.counted && L.monthKeyWib(d.delivered_at) === month);
  const meta = await orderMeta(dels.map((d) => d.order_id));
  const hs = {};
  const hIds = [...new Set(dels.map((d) => d.order_id))];
  for (let i = 0; i < hIds.length; i += 200) {
    const { data } = await supabase.from("heart_orders").select("order_id, legacy_record_id, customer_name").in("order_id", hIds.slice(i, i + 200));
    for (const h of data || []) hs[h.order_id] = h;
  }
  const byOrder = {};
  for (const d of dels) {
    const k = d.order_id;
    const r = (byOrder[k] ||= { order_id: k, order_code: meta[k]?.order_code || String(k).slice(0, 8).toUpperCase(), legacy_record_id: hs[k]?.legacy_record_id || null, customer_name: hs[k]?.customer_name || null, product_type: d.product_type, hearts: 0, wage_idr: 0, late: 0, count: 0, tambal: 0 });
    r.hearts += Number(d.amount) || 0;
    r.wage_idr += Number(d.wage_eff) || 0;
    if (L.isLateDelivery(d)) r.late += 1;
    if (L.isTambalDelivery(d)) r.tambal += 1; // kiriman susulan yang dicatat admin
    r.count += 1;
  }
  const { data: adj } = await supabase.from("heart_payroll_adjustments").select("kind, amount_idr, note, created_at").eq("worker_id", worker.id).eq("month", `${month}-01`).order("created_at");
  const allNames = admin || !(adj || []).some((a) => a.note) ? [] : (await loadWorkers()).map((x) => x.name);
  const noteOf = (n) => (admin ? n : L.financeNoteForWorker(n, worker.name, allNames));
  return ok("payroll_detail", {
    month,
    summary,
    orders: Object.values(byOrder).map((r) => ({ ...r, wage_idr: Math.round(r.wage_idr) })),
    adjustments: (adj || []).map((a) => ({ kind: a.kind, amount_idr: Math.round(Number(a.amount_idr) || 0), note: noteOf(a.note || null), created_at: a.created_at })),
  });
}
// Catatan worker ke pembeli (tampil di halaman order pembeli).
async function workerSetNote(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const { h, error } = await ownHeart(worker, p.order_id);
  if (error) return error;
  // Catatan hanya untuk order yang masih berjalan (bukan selesai/batal).
  if (!L.WORKER_NOTE_STATUSES.includes(h.queue_status)) return refuse(`Order sudah ${h.queue_status} — catatan tidak bisa diubah lagi.`);
  const note = String(p.note ?? "").trim().slice(0, 300) || null;
  const { data: u } = await supabase
    .from("heart_orders")
    .update({ worker_note: note })
    .eq("order_id", h.order_id)
    .eq("worker_id", worker.id)
    .in("queue_status", L.WORKER_NOTE_STATUSES)
    .select("order_id")
    .maybeSingle();
  if (!u) return refuse("Status order berubah — muat ulang.");
  await audit(actor, source, "heart_worker_note", h.order_id, { worker_note: h.worker_note }, { worker_note: note });
  return ok("Catatan tersimpan");
}

// Port updateDailyLimit: hanya Reguler (sama seperti sistem lama — limit Event
// = qty/hari event, tidak diubah worker). Idempoten bila nilai sama.
async function updateDailyLimit(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const h = await loadHeart(p.order_id);
  if (!h || h.worker_id !== worker.id) return refuse("Order tidak ditemukan", 404);
  if (h.product_type !== "reguler") return refuse("Limit harian hanya bisa diubah untuk Heart Reguler (Event mengikuti paket event).", 400);
  if (["done", "cancelled"].includes(h.queue_status)) return refuse(`Status ${h.queue_status} — tidak bisa diubah.`);
  const { data: o } = await supabase.from("orders").select("product_id").eq("id", h.order_id).maybeSingle();
  const { data: product } = o?.product_id ? await supabase.from("products").select("notes").eq("id", o.product_id).maybeSingle() : { data: null };
  const v = L.validateDailyLimit(p.daily, h.qty, productDaily(product));
  if (!v.ok) return refuse(v.error, 400);
  if (Number(h.daily_limit) === v.daily) return ok(`Limit harian diubah jadi ${v.daily}`, { daily: v.daily, max: v.max, unchanged: true });
  const { data: u } = await supabase
    .from("heart_orders")
    .update({ daily_limit: v.daily })
    .eq("order_id", h.order_id)
    .eq("worker_id", worker.id)
    .not("queue_status", "in", "(done,cancelled)")
    .select("order_id")
    .maybeSingle();
  if (!u) return refuse("Status berubah, coba lagi.");
  await audit(actor, source, "heart_daily_limit", h.order_id, { daily_limit: h.daily_limit }, { daily_limit: v.daily });
  return ok(`Limit harian diubah jadi ${v.daily}`, { daily: v.daily, max: v.max });
}

// Port setProductStatus: worker buka/tutup slot produknya sendiri. Router
// (L.availableWorkers → workerOpen) tidak mengirim order baru ke slot tutup.
async function setProductStatus(worker, p, actor, source) {
  const lock = workerCanAct(worker);
  if (lock) return refuse(lock, 403);
  const type = String(p.product || "").toLowerCase().replace(/^heart\s+/, "");
  if (!L.PRODUCT_TYPES.includes(type)) return refuse("Produk tidak valid.", 400);
  const st = String(p.status || "").toLowerCase();
  if (st !== "open" && st !== "close") return refuse("Status harus Open/Close.", 400);
  const col = `open_${type}`;
  const val = st === "open";
  if (worker[col] === val) return ok(`Slot Heart ${type}: ${val ? "buka" : "tutup"}`, { product: type, open: val, unchanged: true });
  const { error } = await supabase.from("heart_workers").update({ [col]: val }).eq("id", worker.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, source, "heart_product_status", null, { worker: worker.name, [col]: worker[col] }, { worker: worker.name, [col]: val });
  if (val) side(runRouter({ label: "router" }), "router setelah buka slot");
  return ok(`Slot Heart ${type}: ${val ? "buka" : "tutup"}`, { product: type, open: val });
}

// ═══ WORKER ACTIONS ════════════════════════════════════════
export const HEART_WORKER_ACTIONS = {
  send_hearts: (w, p, a) => sendHearts(w, p, a, "heart_worker"),
  send_today: (w, p, a) => sendToday(w, p, a, "heart_worker"),
  send_all: (w, p, a) => sendAll(w, p, a, "heart_worker"),
  mark_bot_added: (w, p, a) => markBotAdded(w, p, a, "heart_worker"),
  toggle_pause: (w, p, a) => togglePause(w, p, a, "heart_worker"),
  set_status: (w, p, a) => setWorkStatus(w, p, a, "heart_worker"),
  adjust_delivery: (w, p, a) => adjustDelivery(w, p, a, "heart_worker"),
  my_payroll: async (w) => ok("payroll", { months: await computePayroll(w.id), pending_refund_requests: await pendingRefundRequests(w.id) }),
  set_note: (w, p, a) => workerSetNote(w, p, a, "heart_worker"),
  update_daily_limit: (w, p, a) => updateDailyLimit(w, p, a, "heart_worker"),
  set_product_status: (w, p, a) => setProductStatus(w, p, a, "heart_worker"),
  // baca (tanpa mutasi)
  me: (w) => workerMe(w),
  my_queue: (w) => workerQueue(w),
  order_detail: (w, p) => workerOrderDetail(w, p),
  my_history: (w, p) => workerHistory(w, p),
  my_ratings: (w) => workerRatings(w),
  my_payroll_detail: (w, p) => workerPayrollDetail(w, p),
};
export const HEART_WORKER_READ_ACTIONS = new Set(["me", "my_queue", "order_detail", "my_history", "my_ratings", "my_payroll", "my_payroll_detail"]);

// ═══ ADMIN: reassign / split / refund ══════════════════════
async function reassign(p, actor, { split = false } = {}) {
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  const nw = await loadWorker(p.worker_id);
  if (!nw || nw.status !== "active") return refuse("Worker tujuan tidak aktif", 400);
  if (!L.workerOpen(nw, h.product_type)) return refuse(`Slot ${h.product_type} ${nw.name} tutup`);
  if (h.worker_id === nw.id) return refuse("Worker sama");
  if (!["running", "paused", "expired", "waiting"].includes(h.queue_status)) return refuse(`Status ${h.queue_status} — tidak bisa dipindah.`);
  const old = h.worker_id ? await loadWorker(h.worker_id) : null;
  let plan = null;
  if (split) {
    const { data: dels } = await supabase.from("heart_deliveries").select("amount").eq("order_id", h.order_id).eq("worker_id", h.worker_id);
    plan = L.splitPlan({ qty: h.qty, sent: h.sent, currentWorkerDelivered: (dels || []).reduce((s, d) => s + Number(d.amount), 0) });
    if (!plan.ok) return refuse(plan.reason);
  }
  const patch = L.reassignPatch(h, nw.id, new Date(), { split });
  if (h.queue_status === "waiting") {
    patch.queue_status = "running";
    patch.assigned_at = nowIso();
  }
  if (split) patch.split_history = [...(h.split_history || []), { from: old?.name || null, from_id: h.worker_id, to: nw.name, to_id: nw.id, my_done: plan.myDone, remaining: plan.remaining, at: nowIso() }];
  if (patch.assigned_at && (h.product_type === "instant" || h.product_type === "special")) {
    const st = await getSettings();
    patch.deadline_at = L.deadlineAt(patch.assigned_at, deadlineDaysFor(st, h.product_type)).toISOString();
  }
  // Guard data basi: sent ikut dicek (kiriman masuk di antara baca & tulis → split/reassign
  // memakai angka lama) → tolak, admin muat ulang.
  let q = supabase.from("heart_orders").update(patch).eq("order_id", h.order_id).eq("queue_status", h.queue_status).eq("sent", h.sent);
  q = h.worker_id ? q.eq("worker_id", h.worker_id) : q.is("worker_id", null);
  const { data: upd } = await q.select("*").maybeSingle();
  if (!upd) return refuse("Order berubah, muat ulang.");
  if (h.queue_status === "waiting") await supabase.from("orders").update({ status: "fulfilling", fulfilling_at: nowIso() }).eq("id", h.order_id).eq("status", "paid");
  await audit(actor, "heart_admin", split ? "heart_split" : "heart_reassign", h.order_id, { worker: old?.name || null }, { worker: nw.name, ...(plan ? { my_done: plan.myDone, remaining: plan.remaining } : {}) });
  await side(deleteHeartMessage(h.worker_tg_chat_id, h.worker_tg_message_id), "hapus notif lama");
  const order = await loadOrder(h.order_id);
  if (order) await side(notifyAssigned(nw, order, upd, split ? "split" : "new", split ? plan.remaining : null), "notif worker baru");
  return ok(split ? `Split: ${old?.name} ${plan.myDone} → ${nw.name} sisa ${plan.remaining}` : `Reassigned: ${old?.name || "-"} → ${nw.name}`);
}

// refund_do umum hanya menerima order DONE/gagal; order Heart yang dibatalkan sebelum dikerjakan
// masih "paid"/"fulfilling" → ubah dulu ke "failed" (pola Joki), kembalikan bila refund gagal
// dan uang belum pindah (refund_order atomik → refunded_at terisi = sudah sukses).
// Refund manual order PayPal: ingatkan admin nominal USD yang harus dikirim balik.
const paypalSendNote = (r) => (r?.data?.refund_usd != null ? ` — kirim balik lewat PayPal: $${Number(r.data.refund_usd).toFixed(2)}` : "");
export async function refundHeartOrder(orderId, mode, actor) {
  const { data: o } = await supabase.from("orders").select("id, status, refunded_at, payment_method").eq("id", orderId).maybeSingle();
  if (!o) return { ok: false, message: "Order tidak ditemukan" };
  const methodWhy = L.refundMethodBlock(o);
  if (methodWhy) return { ok: false, message: methodWhy };
  const prev = o.status;
  let flipped = false;
  if (["paid", "fulfilling"].includes(prev)) {
    const { data: f } = await supabase.from("orders").update({ status: "failed" }).eq("id", orderId).eq("status", prev).is("refunded_at", null).select("id").maybeSingle();
    if (!f) return { ok: false, message: "Status order berubah, muat ulang." };
    flipped = true;
  }
  let r = null;
  try {
    const { refundDoCore } = await import("../order-actions.js");
    r = await refundDoCore(orderId, mode, actor);
  } catch (e) {
    r = { ok: false, message: String(e?.message || e).slice(0, 200) };
  }
  if (!r?.ok && flipped) {
    const { data: chk } = await supabase.from("orders").select("refunded_at").eq("id", orderId).maybeSingle();
    if (chk?.refunded_at) return { ok: true, message: "Refund tercatat", data: null };
    await supabase.from("orders").update({ status: prev }).eq("id", orderId).eq("status", "failed").is("refunded_at", null);
  }
  return r;
}

async function refundFull(p, actor) {
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  const g = L.canFullRefund(h);
  if (!g.ok) return refuse(g.reason);
  // Wise / legacy_wise / legacy_paypal tidak bisa direfund; PayPal bisa (harga dasar, tanpa
  // potongan) tapi mode manual butuh USD dasar tercatat, mode wallet butuh akun —
  // cek sebelum antrean dibatalkan (refund_order RPC juga menolak).
  const { data: payOrd } = await supabase.from("orders").select("payment_method, payment_meta, user_id").eq("id", h.order_id).maybeSingle();
  const methodWhy = L.refundMethodBlock(payOrd);
  if (methodWhy) return refuse(methodWhy);
  const mode = String(p.mode || "");
  if (!["wallet", "manual"].includes(mode)) return refuse("Mode refund tidak valid", 400);
  const payWhy = L.refundModeBlock(payOrd, mode);
  if (payWhy) return refuse(payWhy);
  const { data: upd } = await supabase
    .from("heart_orders")
    .update({ queue_status: "cancelled", complaint: "refund", worker_id: null })
    .eq("order_id", h.order_id)
    .eq("sent", 0)
    .is("worker_id", null)
    .in("queue_status", L.REFUNDABLE_QUEUE)
    .select("order_id")
    .maybeSingle();
  if (!upd) return refuse("Status berubah, muat ulang.");
  const r = await refundHeartOrder(h.order_id, mode, actor);
  if (!r?.ok) {
    await supabase.from("heart_orders").update({ queue_status: h.queue_status, complaint: h.complaint, worker_id: h.worker_id }).eq("order_id", h.order_id);
    return refuse(r?.message || "Refund gagal");
  }
  await audit(actor, "heart_admin", "heart_refund_full", h.order_id, { queue_status: h.queue_status }, { queue_status: "cancelled", mode });
  await side(deleteHeartMessage(h.worker_tg_chat_id, h.worker_tg_message_id), "hapus notif");
  return ok(`Refund penuh berhasil${paypalSendNote(r)}`, r.data);
}

// Refund parsial DIHAPUS (ADDENDUM #11). Data partial:<h>h=<Rp> historis tetap
// tersimpan di complaint/refund_heart/refund_idr sebagai riwayat read-only.

// ═══ PAYROLL ═══════════════════════════════════════════════
// Baris kiriman worker + qty/source order (input applyPayrollRules / payrollMonthly).
async function payrollDeliveryRows(workerId, orderIds = null) {
  const dels = [];
  if (orderIds) {
    for (let i = 0; i < orderIds.length; i += 200) {
      const chunk = orderIds.slice(i, i + 200);
      dels.push(...(await pageAll(() => supabase.from("heart_deliveries").select("id, order_id, delivered_at, amount, wage_idr, status, source, product_type, late, reason").eq("worker_id", workerId).in("order_id", chunk).order("delivered_at").order("id"))));
    }
  } else {
    dels.push(...(await pageAll(() => supabase.from("heart_deliveries").select("id, order_id, delivered_at, amount, wage_idr, status, source, product_type, late, reason").eq("worker_id", workerId).order("delivered_at").order("id"))));
  }
  const ids = [...new Set(dels.map((d) => d.order_id))];
  const meta = {};
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase.from("heart_orders").select("order_id, qty, source").in("order_id", ids.slice(i, i + 200));
    for (const h of data || []) meta[h.order_id] = h;
  }
  return dels.map((d) => ({ ...d, order_qty: meta[d.order_id]?.qty ?? null, order_source: meta[d.order_id]?.source }));
}

// Permintaan refund pembeli yang masih terbuka di order milik worker (info tab Upah, seperti Joki).
async function pendingRefundRequests(workerId) {
  const { count } = await supabase.from("heart_orders").select("order_id", { count: "exact", head: true }).eq("worker_id", workerId).like("complaint", "refund_request%").neq("queue_status", "cancelled");
  return Number(count) || 0;
}
export async function computePayroll(workerId) {
  const rows = await payrollDeliveryRows(workerId);
  const adj = await pageAll(() => supabase.from("heart_payroll_adjustments").select("month, kind, amount_idr").eq("worker_id", workerId));
  return L.payrollMonthly(rows, adj);
}

async function financeAdd(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const kind = String(p.kind || "").toLowerCase();
  if (!["bonus", "deduction", "payment", "withdraw"].includes(kind)) return refuse("Jenis tidak valid. Pilih: bonus, deduction, payment, withdraw", 400);
  const amount = Math.abs(Number(p.amount));
  if (!(amount > 0)) return refuse("Nominal tidak valid.", 400);
  const month = /^\d{4}-\d{2}$/.test(String(p.month || "")) ? `${p.month}-01` : `${L.monthKeyWib(new Date())}-01`;
  const noteTxt = p.note ? String(p.note).slice(0, 200) : null;
  // request_id (UUID per dialog panel): klik ulang / ulang setelah timeout tidak mencatat entri kedua.
  return withRequestClaim(supabase, p.request_id, "heart_finance_add", async () => {
    const { data, error } = await supabase.from("heart_payroll_adjustments").insert({ worker_id: w.id, month, kind, amount_idr: amount, note: noteTxt, created_by: isUuid(actor?.user_id) ? actor.user_id : null }).select("id").single();
    // DB menolak → jangan mengaku berhasil dan jangan tulis audit.
    if (error || !data?.id) return { ...refuse(`Gagal menyimpan: ${String(error?.message || "tidak ada baris tersimpan").slice(0, 160)}`), uncertain: outcomeUnknown(error) };
    await audit(actor, "heart_admin", "heart_finance_add", null, null, { worker: w.name, kind, amount, month, id: data.id });
    return ok(`${kind} Rp${amount.toLocaleString("id-ID")} untuk ${w.name}`, { id: data.id });
  }, { worker_id: w.id, kind, amount, month, note: noteTxt });
}

// Batalkan (hapus) satu penyesuaian payroll. PIN dicek di web (route admin heart action).
// Data hasil migrasi (legacy_key) tidak bisa dihapus: sinkron bayangan akan menulisnya lagi.
// Baris lengkap disimpan di audit (before) supaya bisa ditelusuri.
async function financeVoid(p, actor) {
  const id = Number(p.adjustment_id);
  if (!Number.isInteger(id) || id <= 0) return refuse("adjustment_id tidak valid", 400);
  const reason = String(p.reason ?? "").trim().slice(0, 200);
  if (reason.length < 3) return refuse("Alasan pembatalan wajib diisi", 400);
  const { data: a } = await supabase.from("heart_payroll_adjustments").select("*").eq("id", id).maybeSingle();
  if (!a) return refuse("Penyesuaian tidak ditemukan (mungkin sudah dibatalkan)", 404);
  if (p.worker_id && a.worker_id !== p.worker_id) return refuse("Penyesuaian bukan milik worker ini", 400);
  if (a.legacy_key) return refuse("Data hasil migrasi sistem lama — tidak bisa dibatalkan. Tambahkan bonus/potongan lawan.");
  const { data: del, error } = await supabase.from("heart_payroll_adjustments").delete().eq("id", id).select("id").maybeSingle();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!del) return refuse("Sudah dibatalkan admin lain — muat ulang.");
  const w = await loadWorker(a.worker_id);
  await audit(actor, "heart_admin", "heart_finance_void", null, { ...a, worker: w?.name || null }, { voided: true, reason });
  return ok(`${a.kind} Rp${Math.round(Number(a.amount_idr) || 0).toLocaleString("id-ID")} dibatalkan`);
}

async function markPaid(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  if (!/^\d{4}-\d{2}$/.test(String(p.month || ""))) return refuse("Format bulan harus YYYY-MM", 400);
  const months = await computePayroll(w.id);
  const m = months.find((x) => x.monthKey === p.month);
  if (!m) return refuse(`Belum ada data payroll ${p.month}`, 404);
  if (L.remainingToPay(m) <= 0) return refuse("Sudah lunas (sisa Rp 0)");
  // Atomik di DB: kunci worker + cek total dibayar belum berubah (klik ganda → 'stale').
  const { data, error } = await supabase.rpc("heart_mark_paid", {
    p_worker: w.id,
    p_month: `${p.month}-01`,
    p_total: m.total,
    p_paid_seen: m.paid,
    p_by: isUuid(actor?.user_id) ? actor.user_id : null,
    p_note: `Auto-paid [${p.month}] by Owner panel`,
  });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) return refuse(data?.code === "already_paid" ? "Sudah lunas (sisa Rp 0)" : "Data payroll berubah (mungkin sudah dibayar) — muat ulang.");
  await audit(actor, "heart_admin", "heart_mark_paid", null, { worker: w.name, month: p.month, balance: m.balance }, { paid: data.amount });
  return ok(`Dibayar Rp ${Number(data.amount).toLocaleString("id-ID")} untuk ${p.month}`, { amount: data.amount });
}

// sendMonthlyFinalPayrollHeart: rekap bulan lalu → heart_payroll_months + Telegram.
// Kunci heart_cron_runs diambil dulu (2 instance tidak dobel), tapi DILEPAS lagi
// bila penulisan payroll gagal, supaya jadwal berikutnya (tiap jam tgl 1–7)
// mengulang otomatis. Notif baru dikirim setelah SEMUA baris payroll tersimpan.
export async function releaseCronRun(job, period, client = supabase) {
  const { error } = await client.from("heart_cron_runs").delete().eq("job", job).eq("period", String(period));
  return !error;
}
export async function monthlyPayroll(now = new Date(), deps = {}) {
  const db = deps.db || supabase;
  const cur = L.monthKeyWib(now);
  const [y, mo] = cur.split("-").map(Number);
  const prev = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  const lock = await claimCronRun("monthly_payroll", prev, db);
  if (!lock.claimed) {
    if (lock.error) throw new Error(lock.reason);
    return ok(`payroll ${prev} dilewati (${lock.reason})`);
  }
  const rows = [];
  try {
    const workers = await (deps.loadWorkers || loadWorkers)();
    for (const w of workers) {
      const months = await (deps.computePayroll || computePayroll)(w.id);
      const m = months.find((x) => x.monthKey === prev);
      if (!m) continue;
      const { error } = await db.from("heart_payroll_months").upsert({
        worker_id: w.id,
        month: `${prev}-01`,
        gross_idr: m.delivery,
        bonus_idr: Math.round(m.bonus),
        deduction_idr: Math.round(m.deduction),
        net_idr: m.total,
        paid_idr: m.paid,
        snapshot: m,
      });
      if (error) throw new Error(`simpan payroll ${w.name} gagal: ${String(error.message).slice(0, 120)}`);
      rows.push({ w, m });
    }
  } catch (e) {
    const released = await releaseCronRun("monthly_payroll", prev, db).catch(() => false);
    throw new Error(`payroll ${prev} gagal${released ? " (akan diulang otomatis)" : " — KUNCI TIDAK TERLEPAS, hapus heart_cron_runs monthly_payroll/" + prev}: ${e?.message || e}`);
  }
  const send = deps.sendHeart || sendHeart;
  const notifyOwner = deps.notifyHeartOwner || notifyHeartOwner;
  const lines = [];
  for (const { w, m } of rows) {
    const msg = `💰 <b>Payroll ${prev}</b> — ${esc(w.name)}\nKirim: Rp${m.delivery.toLocaleString("id-ID")}\nBonus: Rp${Math.round(m.bonus).toLocaleString("id-ID")}\nPotongan: Rp${Math.round(m.deduction).toLocaleString("id-ID")}\nTotal: <b>Rp${m.total.toLocaleString("id-ID")}</b>\nDibayar: Rp${m.paid.toLocaleString("id-ID")}\nSisa: <b>Rp${m.balance.toLocaleString("id-ID")}</b>`;
    if (w.status === "active" && w.tg_chat_id) await side(send(w.tg_chat_id, msg), "rekap worker");
    lines.push(msg);
  }
  if (lines.length) await side(notifyOwner(lines.join("\n\n")), "rekap owner");
  return ok(`payroll ${prev}: ${lines.length} worker`);
}

// Admin menolak permintaan refund pembeli → order lanjut (router bisa assign lagi).
async function refundReject(p, actor) {
  const { data: h } = await supabase.from("heart_orders").select("order_id, complaint").eq("order_id", p.order_id).maybeSingle();
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (!L.isRefundRequest(h.complaint)) return refuse("Tidak ada permintaan refund di order ini.");
  const note = String(p.note ?? "").trim().slice(0, 200) || null;
  const { data: u } = await supabase
    .from("heart_orders")
    .update({ complaint: `refund_rejected:${JSON.stringify({ at: nowIso(), note })}` })
    .eq("order_id", h.order_id)
    .eq("complaint", h.complaint)
    .select("order_id")
    .maybeSingle();
  if (!u) return refuse("Data berubah — muat ulang.");
  await audit(actor, "heart_admin", "heart_refund_reject", h.order_id, { complaint: "refund_request" }, { complaint: "refund_rejected", note });
  side(runRouter({ label: "router" }), "router setelah tolak refund");
  return ok("Permintaan refund ditolak. Order lanjut.");
}

// ═══ WORKER ADMIN (tambah / ubah / resign) ═════════════════
const WORKER_EDITABLE = ["tg_chat_id", "wa_group_url", "limit_instant", "limit_special", "limit_reguler", "open_instant", "open_special", "open_reguler", "open_event", "rate_mode", "rate_pct", "rate_instant_100", "rate_special_100", "rate_reguler_100", "rate_event_100", "sort_order"];
// Link grup WA worker (parity Joki 15/12; kolom heart_workers.wa_group_url, migrasi 2026121510).
// Kosong → null (hapus). Hanya https chat.whatsapp.com / wa.me (sama dengan CHECK di DB).
export const WA_GROUP_RE = /^https:\/\/(chat\.whatsapp\.com|wa\.me)\//;
export function normWaGroupUrl(v) {
  const s = String(v ?? "").trim().slice(0, 300);
  if (!s) return { value: null };
  return WA_GROUP_RE.test(s) ? { value: s } : { error: "Link grup WA harus diawali https://chat.whatsapp.com/ atau https://wa.me/" };
}
function pickWorkerFields(p) {
  const out = {};
  for (const k of WORKER_EDITABLE) if (p[k] !== undefined) out[k] = p[k];
  return out;
}
const normEmail = (e) => String(e || "").trim().toLowerCase();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Satu akun Google = worker Heart ATAU Joki (pola emailTaken Joki). Tabel jsky_* hanya
// dibaca; bila belum ada (Joki belum di-migrasi) → dilewati.
async function emailTakenByJoki(email) {
  const { data, error } = await supabase.from("jsky_worker_whitelist").select("worker_id").eq("email", email).maybeSingle();
  if (!error && data) return "Email ini sudah terdaftar sebagai worker Joki — satu akun hanya untuk satu layanan.";
  return null;
}

async function workerCreate(p, actor) {
  const name = String(p.name || "").trim().slice(0, 40);
  const email = normEmail(p.email);
  if (!name) return refuse("Nama wajib", 400);
  if (!EMAIL_RE.test(email)) return refuse("Email Google tidak valid", 400);
  const joki = await emailTakenByJoki(email);
  if (joki) return refuse(joki);
  const { data: resigned } = await supabase.from("heart_workers").select("id").eq("name", name).maybeSingle();
  if (resigned) return refuse("Nama sudah dipakai (termasuk worker lama).");
  const fields = pickWorkerFields(p);
  if (fields.wa_group_url !== undefined) {
    const g = normWaGroupUrl(fields.wa_group_url);
    if (g.error) return refuse(g.error, 400);
    if (g.value) fields.wa_group_url = g.value;
    else delete fields.wa_group_url;
  }
  const { data: w, error } = await supabase.from("heart_workers").insert({ name, email, status: "active", ...fields }).select("*").single();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  const { error: e2 } = await supabase.from("heart_worker_whitelist").insert({ email, worker_id: w.id, created_by: isUuid(actor?.user_id) ? actor.user_id : null });
  if (e2) {
    await supabase.from("heart_workers").delete().eq("id", w.id);
    return refuse(`Email sudah terdaftar / gagal whitelist: ${String(e2.message).slice(0, 120)}`);
  }
  await audit(actor, "heart_admin", "heart_worker_create", null, null, { worker: name, email });
  return ok(`Worker ${name} ditambahkan. Login Google dengan ${email} untuk masuk panel.`, { worker_id: w.id });
}

async function workerUpdate(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const patch = pickWorkerFields(p);
  if (patch.wa_group_url !== undefined) {
    const g = normWaGroupUrl(patch.wa_group_url);
    if (g.error) return refuse(g.error, 400);
    patch.wa_group_url = g.value;
  }
  if (!Object.keys(patch).length) return refuse("Tidak ada perubahan", 400);
  const { error } = await supabase.from("heart_workers").update(patch).eq("id", w.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, w[k]]));
  await audit(actor, "heart_admin", "heart_worker_update", null, { worker: w.name, ...before }, { worker: w.name, ...patch });
  return ok("Tersimpan");
}

// startResignWorker: active → resigning (dibekukan).
async function resignStart(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const { data: u } = await supabase.from("heart_workers").update({ status: "resigning" }).eq("id", w.id).eq("status", "active").select("id").maybeSingle();
  if (!u) return refuse(`Status ${w.status} — tidak bisa mulai resign.`);
  await audit(actor, "heart_admin", "heart_resign_start", null, { worker: w.name, status: w.status }, { status: "resigning" });
  return ok(`${w.name} dibekukan (resigning). Pindahkan order aktif lalu finalisasi.`);
}

// migrateAllOrdersForResign: targets {instant, special, reguler, event} → worker_id.
async function resignMigrate(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  if (w.status !== "resigning") return refuse("Mulai resign dulu.");
  const targets = p.targets || {};
  const { data: active } = await supabase.from("heart_orders").select("order_id, product_type").eq("worker_id", w.id).in("queue_status", ["waiting", "running", "paused", "expired"]);
  const results = [];
  for (const h of active || []) {
    const to = targets[h.product_type];
    if (!to) {
      results.push({ order_id: h.order_id, ok: false, message: `Tidak ada target ${h.product_type}` });
      continue;
    }
    const r = await reassign({ order_id: h.order_id, worker_id: to }, actor);
    results.push({ order_id: h.order_id, ok: r.ok, message: r.message });
  }
  const moved = results.filter((r) => r.ok).length;
  return ok(`${moved}/${results.length} order dipindah`, { results });
}

// finalizeResignWorker: tanpa order aktif → payment akhir (Σ saldo positif),
// status resigned, cabut role worker + whitelist.
async function resignFinalize(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  if (w.status !== "resigning") return refuse("Mulai resign dulu.");
  const months = await computePayroll(w.id);
  // Saldo minus (potongan koreksi yang dibawa ke bulan berjalan, kelebihan bayar) menutup
  // saldo positif dulu — tidak dibuang diam-diam (QC keuangan 14/12/2026).
  const settle = L.resignSettlement(months);
  const balances = settle.balances;
  const paidSeen = months.reduce((s, m) => s + m.paid, 0);
  // Atomik di DB: kunci worker, resigning→resigned dulu, cek tanpa order aktif & payroll
  // tidak berubah, lalu payment akhir + cabut role/whitelist. Klik kedua → bad_status.
  const { data, error } = await supabase.rpc("heart_resign_finalize", {
    p_worker: w.id,
    p_balances: balances,
    p_paid_seen: paidSeen,
    p_by: isUuid(actor?.user_id) ? actor.user_id : null,
  });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) {
    const msg = { bad_status: `Status ${data?.status || "?"} — sudah difinalisasi?`, active_orders: `Masih ada ${data?.count} order aktif — pindahkan dulu.`, stale: "Payroll berubah, muat ulang." }[data?.code];
    return refuse(msg || "Ditolak");
  }
  await audit(actor, "heart_admin", "heart_resign_finalize", null, { worker: w.name, status: "resigning" }, { status: "resigned", final_payment: data.final_payment, negative_months: settle.negative_months, uncovered: settle.uncovered });
  const minus = settle.negative_months.length
    ? ` Saldo minus ${settle.negative_months.map((x) => `${x.month} Rp${x.balance.toLocaleString("id-ID")}`).join(", ")} sudah dipotong.` +
      (settle.uncovered > 0 ? ` Sisa minus Rp${settle.uncovered.toLocaleString("id-ID")} tidak tertutup (worker kelebihan bayar).` : "")
    : "";
  return ok(`${w.name} resigned. Pembayaran akhir Rp${Number(data.final_payment).toLocaleString("id-ID")}.${minus}`, { final_payment: data.final_payment, negative_months: settle.negative_months, uncovered: settle.uncovered });
}

async function adminSetWorkStatus(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  return setWorkStatus(w, p, actor, "heart_admin");
}

// ═══ TAMBAL (21/12/2026) — kiriman susulan hari terlewat, KHUSUS ADMIN, order Reguler ═══
// Kenapa perlu: kirim harian hanya sekali per hari Sky (canSendToday + p_require_can_send_before
// + indeks heart_deliveries_daily_once) dan jumlahnya satu limit harian — hari yang terlewat
// tidak bisa dicatat lagi lewat alur biasa. Tambal mencatat SATU baris per hari terlewat atas
// nama worker pemegang order, upah NORMAL (aturan rate sama dengan kiriman biasa; order lama
// bertipe Migrated tetap Rp0), tanpa memakai jatah kirim hari ini. Lihat L.tambalPlan.
// Fungsi RPC Tambal ada? (migrasi 2026122102). Dicek sekali dengan argumen kosong (jawaban
// 'not_found' = ada); hasil "ada" disimpan, "belum ada" dicek ulang tiap 60 dtk. Dipakai supaya
// tombol Tambal tidak tampil sebelum migrasi (tanpa error / alert).
let tambalRpc = { ready: null, at: 0 };
export function _resetTambalProbe() {
  tambalRpc = { ready: null, at: 0 };
}
const TAMBAL_OFF_MSG = "Fitur Tambal belum aktif di database (migrasi 2026122102 belum di-apply).";
async function tambalRpcReady() {
  if (tambalRpc.ready === true) return true;
  if (tambalRpc.ready === false && Date.now() - tambalRpc.at < 60_000) return false;
  const { error } = await supabase.rpc("heart_tambal_delivery", { p_order: null, p_worker: null, p_amount: null, p_rate: null, p_days: [], p_today: null, p_min_day: null, p_reset_hour: null, p_bot: null, p_by: null, p_expected_sent: null, p_client_req: null });
  // Hanya "fungsi tidak ada" yang berarti belum aktif; error lain (jaringan) tidak menyimpulkan apa pun.
  if (error && !isMissingRpcSignature(error)) return true;
  tambalRpc = { ready: !error, at: Date.now() };
  return tambalRpc.ready;
}
const TAMBAL_AUDIT_ACTIONS = ["heart_pause_toggle", "heart_reassign", "heart_split", "heart_daily_limit", "heart_edit"];
async function tambalContext(orderId) {
  const h = await loadHeart(orderId);
  if (!h) return { error: refuse("Order tidak ditemukan", 404) };
  if (!h.worker_id) return { error: refuse("Order belum punya worker", 409) };
  const worker = await loadWorker(h.worker_id);
  if (!worker) return { error: refuse("Worker tidak ditemukan", 404) };
  const st = await getSettings();
  const dels = await pageAll(() => supabase.from("heart_deliveries").select("id, worker_id, delivered_at, sky_day, amount, status, source, reason, adjusts_id").eq("order_id", h.order_id).order("id"));
  const { data: au } = await supabase.from("admin_audit_log").select("created_at, action, before, after").eq("order_id", h.order_id).in("action", TAMBAL_AUDIT_ACTIONS).order("created_at").limit(2000);
  const rows = au || [];
  const pauseEvents = rows.filter((a) => a.action === "heart_pause_toggle").map((a) => ({ at: a.created_at, to: a.after?.queue_status })).filter((e) => e.to);
  const moveEvents = rows.filter((a) => a.action === "heart_reassign" || a.action === "heart_split").map((a) => ({ at: a.created_at }));
  // Riwayat limit harian (worker: heart_daily_limit, admin: heart_edit) → limit yang berlaku per hari.
  const dailyChanges = rows.filter((a) => (a.action === "heart_daily_limit" || a.action === "heart_edit") && a.after?.daily_limit != null).map((a) => ({ at: a.created_at, before: a.before?.daily_limit, after: a.after?.daily_limit }));
  // Paket harian produk (batas atas jumlah per hari).
  const { data: o } = await supabase.from("orders").select("product_id").eq("id", h.order_id).maybeSingle();
  const { data: product } = o?.product_id ? await supabase.from("products").select("notes").eq("id", o.product_id).maybeSingle() : { data: null };
  const productDailyMax = L.regulerDaily(h.qty, productDaily(product));
  const now = new Date();
  const pauseIntervals = L.tambalPauseIntervals(await statusLog(worker.id), pauseEvents, now);
  const plan = L.tambalPlan({ h, deliveries: dels, pauseIntervals, moveEvents, dailyChanges, productDaily: productDailyMax, now, resetHour: st.resetHour });
  const rate = L.deliveryRateFor(h, Number(h.worker_rate_snap) || 0);
  return { h, worker, st, plan, rate, now, dels, pauseEvents, productDailyMax };
}
// Bukti per hari terlewat untuk dialog admin: jendela hari Sky (WIB), berapa order LAIN yang
// dikirim worker itu pada hari Sky tsb (hanya jumlah — tanpa data pembeli lain), jeda /
// lanjut / void pada order ini di sekitar hari itu, dan apakah hari itu pernah di-void.
async function tambalEvidence({ h, worker, st, plan, dels, pauseEvents }) {
  const items = plan.items.slice(-L.TAMBAL_MAX_DAYS);
  if (!items.length) return [];
  const days = items.map((x) => x.day);
  // Hanya kiriman HARIAN biasa (reason null) yang jadi bukti "worker aktif hari itu": baris Tambal /
  // Backfill di order lain tidak dihitung, supaya menambal satu order tidak menghapus peringatan
  // di order lain pada hari yang sama (QC 21/12).
  const others = {};
  const { data: sent } = await supabase.from("heart_deliveries").select("order_id, sky_day").eq("worker_id", worker.id).eq("status", "sent").gt("amount", 0).is("reason", null).in("sky_day", days).neq("order_id", h.order_id).limit(5000);
  for (const d of sent || []) (others[String(d.sky_day).slice(0, 10)] ||= new Set()).add(d.order_id);
  const voids = dels.filter((d) => d.status === "adjust").map((d) => ({ at: d.delivered_at, kind: "void" }));
  const ev = [...pauseEvents.map((e) => ({ at: e.at, kind: e.to === "paused" ? "pause" : "resume" })), ...voids].filter((e) => e.at).sort((a, b) => new Date(a.at) - new Date(b.at));
  const DAY = 864e5;
  return items.map((x) => {
    const start = Date.parse(`${x.day}T00:00:00Z`) - L.WIB_OFFSET_MS + st.resetHour * 3600e3; // hari Sky D = D jam reset WIB s.d. D+1
    return {
      day: x.day,
      amount: x.amount,
      window_start: new Date(start).toISOString(),
      window_end: new Date(start + DAY).toISOString(),
      other_orders_sent: others[x.day]?.size || 0,
      voided: plan.voided_days.includes(x.day),
      events: ev.filter((e) => new Date(e.at).getTime() >= start - DAY && new Date(e.at).getTime() < start + 2 * DAY).slice(0, 10),
    };
  });
}
function tambalView({ h, worker, plan, rate }, { ready = true, evidence = [] } = {}) {
  const items = plan.items.slice(-L.TAMBAL_MAX_DAYS);
  return {
    order_id: h.order_id,
    available: ready && plan.ok,
    blocked_reason: !ready ? TAMBAL_OFF_MSG : plan.ok ? null : plan.why,
    missed: plan.missed,
    days: plan.days,
    items, // [{day, amount}] urut naik; menambal n hari = n TERAKHIR
    max_days: Math.min(plan.missed, L.TAMBAL_MAX_DAYS),
    amount_per_day: plan.amount,
    daily_limit: plan.daily,
    product_daily: plan.max_daily,
    left: plan.left,
    due_days: plan.due_days,
    paused_days: plan.paused_days,
    covered_days: plan.covered_days,
    from_day: plan.from_day,
    holder_since: plan.holder_since,
    evidence,
    worker_id: worker.id,
    worker_name: worker.name,
    worker_status: worker.status,
    rate_per_100: rate,
    wage_per_day: L.wageFor(plan.amount, rate),
    unpaid_migrated: h.source === "migrated",
    expected_sent: Number(h.sent) || 0,
  };
}
// Baca saja (untuk "Hari terlewat: N" + dialog konfirmasi di detail order admin).
async function tambalInfo(p) {
  if (!isUuid(p.order_id)) return refuse("order_id tidak valid", 400);
  const c = await tambalContext(p.order_id);
  if (c.error) return c.error;
  const ready = await tambalRpcReady();
  return ok("tambal_info", tambalView(c, { ready, evidence: ready && c.plan.ok ? await tambalEvidence(c) : [] }));
}
async function tambal(p, actor) {
  if (!isUuid(p.order_id)) return refuse("order_id tidak valid", 400);
  const want = p.days == null || p.days === "" ? 1 : Number(p.days);
  if (!Number.isInteger(want) || want < 1 || want > L.TAMBAL_MAX_DAYS) return refuse(`Jumlah hari harus 1–${L.TAMBAL_MAX_DAYS}.`, 400);
  // Pengaman klik ganda / dua tab: id unik per klik + nilai "terkirim" yang dilihat admin (wajib).
  if (!isUuid(p.client_req_id)) return refuse("client_req_id tidak valid", 400);
  const clientReq = String(p.client_req_id).toLowerCase();
  const expectedSent = Number(p.expected_sent);
  if (p.expected_sent == null || p.expected_sent === "" || !Number.isInteger(expectedSent) || expectedSent < 0) return refuse("expected_sent tidak valid", 400);
  const note = String(p.note ?? "").trim().slice(0, 200);
  const c = await tambalContext(p.order_id);
  if (c.error) return c.error;
  const { h, worker, st, plan, rate, now, productDailyMax } = c;
  const source = "heart_admin";
  // Permintaan yang sama diulang (mis. setelah timeout) → jawab "sudah tercatat", jangan dobel.
  const { data: prior } = await supabase.from("heart_deliveries").select("id, order_id").eq("client_req_id", clientReq).maybeSingle();
  if (prior) {
    if (prior.order_id !== h.order_id) return refuse("client_req_id sudah dipakai order lain", 409);
    await ensureFinished(h, actor, source);
    return ok(`Tambal sudah tercatat sebelumnya (${h.sent}/${h.qty}) — tidak dicatat dua kali.`, { duplicate: true, sent: h.sent, qty: h.qty });
  }
  const lock = workerCanAct(worker);
  if (lock) return refuse(`Worker ${worker.name}: ${lock}`, 409);
  if (!passesTestingFilter(st, h)) return refuse("Mode testing: hanya order test.");
  if (!plan.ok) return refuse(plan.why || "Tidak bisa ditambal.");
  if (expectedSent !== Number(h.sent)) return refuse(deliveryRefusal({ code: "stale_sent", sent: h.sent, qty: h.qty }));
  if (want > plan.missed) return refuse(`Hari terlewat hanya ${plan.missed} — tidak bisa menambal ${want} hari.`);
  const items = plan.items.slice(-want); // hari terlewat TERBARU lebih dulu
  const days = items.map((x) => x.day);
  const { data, error } = await supabase.rpc("heart_tambal_delivery", {
    p_order: h.order_id,
    p_worker: worker.id,
    p_amount: productDailyMax, // batas atas per hari (paket harian produk)
    p_rate: rate,
    p_days: items,
    p_today: L.skyDay(now, st.resetHour),
    p_min_day: plan.min_day,
    p_reset_hour: st.resetHour,
    p_bot: h.bot_number || null,
    p_by: isUuid(actor?.user_id) ? actor.user_id : null,
    p_expected_sent: expectedSent,
    p_client_req: clientReq,
    p_reason: L.TAMBAL_REASON,
  });
  if (error) {
    // Migrasi belum di-apply: bukan error server (409, tanpa alert owner / heart_error_logs).
    if (isMissingRpcSignature(error)) return refuse(`Belum bisa: ${TAMBAL_OFF_MSG}`, 409);
    return refuse(`Gagal mencatat: ${String(error.message).slice(0, 160)}`);
  }
  if (data?.code === "duplicate") {
    const done = !!data.done || (Number(data.qty) > 0 && Number(data.sent) >= Number(data.qty));
    if (done) await ensureFinished({ order_id: h.order_id, queue_status: "done" }, actor, source);
    return ok(`Tambal sudah tercatat sebelumnya (${data.sent}/${data.qty}) — tidak dicatat dua kali.`, { duplicate: true, sent: data.sent, qty: data.qty });
  }
  if (!data?.ok) {
    const msg = {
      not_yours: "Order sudah berpindah worker — muat ulang.",
      bad_type: "Tambal hanya untuk order Reguler.",
      no_bot: "Bot belum di-add.",
      bad_days: "Hari yang ditambal tidak valid — muat ulang.",
      bad_amount: "Limit harian 0.",
      day_taken: `Hari Sky ${data?.day || "?"} sudah punya kiriman — muat ulang.`,
      before_holder: `Hari Sky ${data?.day || "?"} sebelum ${worker.name} memegang order ini — tidak bisa ditambal atas namanya.`,
    }[data?.code];
    return refuse(msg || deliveryRefusal(data));
  }
  await audit(actor, source, "heart_tambal", h.order_id, { sent: h.sent }, { sent: data.sent, amount: data.amount, days: data.days, sky_days: days, worker: worker.name, worker_id: worker.id, rate, wage_idr: L.wageFor(data.amount, rate), delivery_ids: data.delivery_ids || [], note: note || null });
  if (data.done) await finishOrder(h.order_id, actor, source);
  return ok(data.done ? `Tambal ${data.days} hari (${data.amount} heart) atas nama ${worker.name} — order selesai ✅` : `Tambal ${data.days} hari (${data.amount} heart) atas nama ${worker.name} tercatat (${data.sent}/${data.qty}).`, { ...data, sky_days: days, rate });
}

// Admin mengirim atas nama worker yang memegang order (mis. koreksi lapangan).
async function adminAsHolder(fn, p, actor) {
  const h = await loadHeart(p.order_id);
  if (!h?.worker_id) return refuse("Order belum punya worker", 409);
  const w = await loadWorker(h.worker_id);
  return fn(w, p, actor, "heart_admin");
}

// ═══ TAHAP A: cancel, edit terbatas, worker on/off,
//     settings, blacklist, pricelist ═══════════════════════
// Cancel order Heart. Belum bayar → cancel_pending web utama. Sudah bayar &
// belum ada kiriman → batalkan antrean + refund penuh lewat refund_do (mode wajib).
async function cancelOrder(p, actor) {
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  const order = await loadOrder(h.order_id);
  if (!order) return refuse("Order tidak ditemukan", 404);
  if (h.queue_status === "cancelled") return refuse("Sudah dibatalkan.");
  const { ORDER_ACTIONS } = await import("../order-actions.js");
  if (["pending_payment", "expired"].includes(order.status)) {
    if (order.status === "pending_payment") {
      const r = await ORDER_ACTIONS.cancel_pending(h.order_id, null, actor);
      if (!r?.ok) return refuse(r?.message || "Gagal membatalkan");
    }
    await supabase.from("heart_orders").update({ queue_status: "cancelled" }).eq("order_id", h.order_id).neq("queue_status", "cancelled");
    await audit(actor, "heart_admin", "heart_cancel", h.order_id, { queue_status: h.queue_status, status: order.status }, { queue_status: "cancelled" });
    return ok("Order dibatalkan (belum dibayar).");
  }
  // Sudah dibayar → cancel = refund penuh; hanya bila belum diproses sama sekali (ADDENDUM #11).
  const g = L.canFullRefund(h);
  if (!g.ok) return refuse(g.reason);
  // Wise / legacy_wise / legacy_paypal tidak bisa direfund; PayPal bisa (harga dasar, tanpa
  // potongan) tapi mode manual butuh USD dasar tercatat —
  // cek sebelum antrean dibatalkan (refund_order RPC juga menolak).
  const { data: payOrd } = await supabase.from("orders").select("payment_method, payment_meta, user_id").eq("id", h.order_id).maybeSingle();
  const methodWhy = L.refundMethodBlock(payOrd);
  if (methodWhy) return refuse(methodWhy);
  const mode = String(p.mode || "");
  if (!["wallet", "manual"].includes(mode)) return refuse("Pilih mode refund (wallet/manual).", 400);
  const payWhy = L.refundModeBlock(payOrd, mode);
  if (payWhy) return refuse(payWhy);
  const { data: upd } = await supabase
    .from("heart_orders")
    .update({ queue_status: "cancelled", complaint: "refund", worker_id: null })
    .eq("order_id", h.order_id)
    .eq("sent", 0)
    .is("worker_id", null)
    .eq("queue_status", h.queue_status)
    .select("order_id")
    .maybeSingle();
  if (!upd) return refuse("Status berubah, muat ulang.");
  const r = await refundHeartOrder(h.order_id, mode, actor);
  if (!r?.ok) {
    await supabase.from("heart_orders").update({ queue_status: h.queue_status, complaint: h.complaint, worker_id: h.worker_id }).eq("order_id", h.order_id);
    return refuse(r?.message || "Refund gagal");
  }
  await audit(actor, "heart_admin", "heart_cancel", h.order_id, { queue_status: h.queue_status, worker_id: h.worker_id }, { queue_status: "cancelled", mode });
  await side(deleteHeartMessage(h.worker_tg_chat_id, h.worker_tg_message_id), "hapus notif");
  if (h.worker_id) {
    const w = await loadWorker(h.worker_id);
    if (w?.tg_chat_id) await side(sendHeart(w.tg_chat_id, `❌ Order <code>${esc(order.order_code)}</code> dibatalkan admin. Tidak perlu dikerjakan.`), "notif batal");
  }
  return ok(`Order dibatalkan & direfund penuh${paypalSendNote(r)}`, r.data);
}

// Edit terbatas (bukan harga/qty/worker): nama, friend code, catatan, limit harian.
export function parseFriendCodes(s) {
  // Pemisah antar kode: koma/titik koma/baris baru (spasi boleh di dalam kode).
  const raw = Array.isArray(s) ? s : String(s || "").split(/[,;\n]+/);
  return raw.map((x) => String(x).trim()).filter(Boolean).map((x) => L.normFriendCode(x) || x);
}
async function editOrder(p, actor) {
  const h = await loadHeart(p.order_id);
  if (!h) return refuse("Order tidak ditemukan", 404);
  if (["done", "cancelled"].includes(h.queue_status)) return refuse(`Status ${h.queue_status} — tidak bisa diedit.`);
  const patch = {};
  if (p.customer_name !== undefined) patch.customer_name = String(p.customer_name || "").trim().slice(0, 60) || null;
  if (p.customer_note !== undefined) patch.customer_note = String(p.customer_note || "").slice(0, 300) || null;
  if (p.worker_note !== undefined) patch.worker_note = String(p.worker_note || "").slice(0, 300) || null;
  if (p.friend_codes !== undefined) {
    const fcs = parseFriendCodes(p.friend_codes);
    const chk = L.checkFriendCodes(fcs, h.product_type === "special");
    if (!chk.ok) return refuse(chk.error, 400);
    patch.friend_codes = chk.codes;
  }
  if (p.daily_limit !== undefined && p.daily_limit !== null && p.daily_limit !== "") {
    if (!["reguler", "event"].includes(h.product_type)) return refuse("Limit harian hanya untuk reguler/event.", 400);
    const d = Math.round(Number(p.daily_limit));
    if (!(d > 0 && d <= 1000)) return refuse("Limit harian tidak valid.", 400);
    patch.daily_limit = d;
  }
  if (!Object.keys(patch).length) return refuse("Tidak ada perubahan", 400);
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, h[k]]));
  const { error } = await supabase.from("heart_orders").update(patch).eq("order_id", h.order_id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "heart_admin", "heart_edit", h.order_id, before, patch);
  return ok("Tersimpan");
}

// Nonaktifkan / aktifkan worker (tanpa resign). Nonaktif hanya bila tanpa order
// aktif; resolveWorker menolak status ≠ active di setiap request.
async function workerDisable(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const { count } = await supabase.from("heart_orders").select("order_id", { count: "exact", head: true }).eq("worker_id", w.id).in("queue_status", ["waiting", "running", "paused", "expired"]);
  if (count) return refuse(`Masih ada ${count} order aktif — pindahkan dulu.`);
  const { data: u } = await supabase.from("heart_workers").update({ status: "disabled" }).eq("id", w.id).eq("status", "active").select("id").maybeSingle();
  if (!u) return refuse(`Status ${w.status} — tidak bisa dinonaktifkan.`);
  await audit(actor, "heart_admin", "heart_worker_disable", null, { worker: w.name, status: w.status }, { status: "disabled" });
  return ok(`${w.name} dinonaktifkan.`);
}
async function workerEnable(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const { data: u } = await supabase.from("heart_workers").update({ status: "active" }).eq("id", w.id).eq("status", "disabled").select("id").maybeSingle();
  if (!u) return refuse(`Status ${w.status} — hanya worker nonaktif yang bisa diaktifkan.`);
  await audit(actor, "heart_admin", "heart_worker_enable", null, { worker: w.name, status: "disabled" }, { status: "active" });
  return ok(`${w.name} aktif lagi.`);
}

// Settings non-rahasia (whitelist kunci + validasi).
export const SETTING_RULES = {
  store_open: "bool",
  testing_mode: "bool",
  announcement: "text",
  announcement_expires_at: "date",
  reset_hour_wib: [0, 23],
  instant_deadline_days: [1, 30],
  special_deadline_days: [1, 30],
  late_penalty_per100: [0, 100000],
  reorder_discount_pct: [0, 50],
  max_unpaid_per_contact: [1, 50],
  max_orders_per_hour: [1, 500],
  default_worker_pct: [0, 100],
  paypal_rate_idr: [1000, 100000],
};
export function validSetting(key, value) {
  const rule = SETTING_RULES[key];
  if (!rule) return { ok: false, reason: "Kunci tidak dikenal" };
  const v = value == null ? "" : String(value).trim();
  if (rule === "bool") return v === "true" || v === "false" ? { ok: true, value: v } : { ok: false, reason: "Harus true/false" };
  if (rule === "text") return { ok: true, value: v.slice(0, 300) };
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
  await audit(actor, "heart_admin", "heart_setting", null, { key, value: st.raw[key] ?? null }, { key, value: v.value });
  return ok(`${key} = ${v.value || "(kosong)"}`);
}

async function blacklistAdd(p, actor) {
  const contact = p.contact ? L.normContact(p.contact) : null;
  const fcN = p.friend_code ? L.normFriendCode(p.friend_code) : "";
  if (fcN === null || fcN === L.ALREADY_FRIENDS) return refuse("Friend code format XXXX-XXXX-XXXX", 400);
  const fc = fcN || null;
  if (!contact && !fc) return refuse("Isi kontak atau friend code", 400);
  const { data, error } = await supabase
    .from("heart_blacklist")
    .insert({ contact, friend_code: fc, reason: p.reason ? String(p.reason).slice(0, 200) : null, created_by: isUuid(actor?.user_id) ? actor.user_id : null })
    .select("id")
    .single();
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "heart_admin", "heart_blacklist_add", null, null, { id: data.id, contact, friend_code: fc });
  return ok("Ditambahkan ke blacklist", { id: data.id });
}
async function blacklistRemove(p, actor) {
  const id = Number(p.id);
  if (!Number.isInteger(id) || id <= 0) return refuse("id tidak valid", 400);
  const { data } = await supabase.from("heart_blacklist").delete().eq("id", id).select("id, contact, friend_code").maybeSingle();
  if (!data) return refuse("Tidak ditemukan", 404);
  await audit(actor, "heart_admin", "heart_blacklist_remove", null, data, null);
  return ok("Dihapus dari blacklist");
}

// Pricelist: ubah satu paket produk game heart-sky-service. Riwayat = audit
// heart_price_change (before/after).
async function priceSet(p, actor) {
  if (!isUuid(p.product_id)) return refuse("product_id tidak valid", 400);
  const { data: prod } = await supabase
    .from("products")
    .select("id, name, category, amount, price_idr, usd_price, is_available, notes, event_start, event_end, supplier, games!inner(slug)")
    .eq("id", p.product_id)
    .eq("games.slug", "heart-sky-service")
    .maybeSingle();
  if (!prod) return refuse("Produk Heart tidak ditemukan", 404);
  const patch = {};
  if (p.price_idr !== undefined) {
    const n = Math.round(Number(p.price_idr));
    if (!(n >= 1000 && n <= 50_000_000)) return refuse("Harga IDR tidak valid", 400);
    patch.price_idr = n;
  }
  if (p.usd_price !== undefined) {
    const n = Number(p.usd_price);
    if (!(n >= 0 && n <= 10000)) return refuse("Harga USD tidak valid", 400);
    patch.usd_price = n;
  }
  if (p.is_available !== undefined) patch.is_available = p.is_available === true || p.is_available === "true";
  if (p.daily !== undefined && p.daily !== null && p.daily !== "") {
    const d = Math.round(Number(p.daily));
    if (!(d > 0 && d <= 1000)) return refuse("Daily tidak valid", 400);
    let notes = {};
    try {
      notes = typeof prod.notes === "string" && prod.notes ? JSON.parse(prod.notes) : {};
    } catch {
      notes = {};
    }
    patch.notes = JSON.stringify({ ...notes, daily: d });
  }
  for (const k of ["event_start", "event_end"]) {
    if (p[k] === undefined) continue;
    if (p[k] === null || p[k] === "") patch[k] = null;
    else if (Number.isNaN(Date.parse(p[k]))) return refuse(`${k} tidak valid`, 400);
    else patch[k] = new Date(p[k]).toISOString();
  }
  if (!Object.keys(patch).length) return refuse("Tidak ada perubahan", 400);
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, prod[k] ?? null]));
  const changed = Object.keys(patch).filter((k) => String(before[k]) !== String(patch[k]));
  if (!changed.length) return refuse("Tidak ada perubahan", 400);
  patch.updated_at = nowIso();
  const { error } = await supabase.from("products").update(patch).eq("id", prod.id);
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await audit(actor, "heart_admin", "heart_price_change", null, { product_id: prod.id, name: prod.name, ...before }, { product_id: prod.id, name: prod.name, ...Object.fromEntries(changed.map((k) => [k, patch[k]])) });
  return ok(`${prod.name} diperbarui`);
}

// ═══ PERBAIKAN QC TAHAP A: fitur lama yang belum ada ═══════════════

// Bulk set received — port adminBulkSetReceived(ByRecord)(worker, [{record, received:N}])
// sistem lama: rekonsiliasi angka "diterima" laporan pembeli per order milik worker.
// Per baris: set total terkirim = N lewat RPC atomik heart_set_received
// (over-log → "Adjustment - Over-log (customer report)"; kurang → "Backfill - Admin
// recorded missing delivery" atas nama worker, masuk payroll; N > qty → dilewati;
// done bila N ≥ qty, kembali running bila < qty). dry_run = pratinjau tanpa menulis.
export function parseReceivedItems(text) {
  const items = [];
  const errors = [];
  for (const raw of String(text || "").split(/\r?\n|;/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z0-9_\-#.]{3,64})\s*[,:=\t ]\s*(\d{1,6})$/);
    if (!m) { errors.push(`Baris tidak dikenali: "${line.slice(0, 60)}" (format: KODE angka)`); continue; }
    items.push({ ref: m[1].replace(/^#/, ""), received: Number(m[2]) });
  }
  const seen = new Set();
  for (const it of items) {
    const k = it.ref.toUpperCase();
    if (seen.has(k)) errors.push(`Kode ${it.ref} ditulis dua kali`);
    seen.add(k);
  }
  return { items, errors };
}
const SET_RECEIVED_MSG = {
  not_found: "Order tidak ditemukan",
  not_yours: "Bukan order worker ini",
  bad_status: "Status antrean tidak bisa diubah",
  bad_amount: "Angka tidak valid",
  over_qty: "Melebihi qty — dilewati",
  no_change: "Sudah sama",
};
async function bulkSetReceived(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  const { items, errors } = parseReceivedItems(p.items);
  if (errors.length) return refuse(errors.slice(0, 5).join(" · "), 400);
  if (!items.length) return refuse("Isi minimal 1 baris: KODE angka", 400);
  if (items.length > 100) return refuse("Maksimal 100 baris sekali jalan", 400);
  const dry = p.dry_run === true || p.dry_run === "true";
  const refs = items.map((i) => i.ref);
  // Cocokkan kode order web (orders.order_code) atau Record ID lama (legacy_record_id).
  const [{ data: byCode }, { data: byRec }] = await Promise.all([
    supabase.from("orders").select("id, order_code").eq("game_slug", "heart-sky-service").in("order_code", refs.map((r) => r.toUpperCase())),
    supabase.from("heart_orders").select("order_id, legacy_record_id").in("legacy_record_id", refs),
  ]);
  const idOf = new Map();
  for (const r of byCode || []) idOf.set(String(r.order_code).toUpperCase(), r.id);
  for (const r of byRec || []) idOf.set(String(r.legacy_record_id).toUpperCase(), r.order_id);
  const st = await getSettings();
  const skyDay = L.skyDay(new Date(), st.resetHour);
  const logs = await statusLog(w.id);
  const results = [];
  for (const it of items) {
    const id = idOf.get(it.ref.toUpperCase());
    if (!id) { results.push({ ref: it.ref, received: it.received, ok: false, message: "Kode tidak ditemukan" }); continue; }
    const h = await loadHeart(id);
    if (!h) { results.push({ ref: it.ref, received: it.received, ok: false, message: "Order tidak ditemukan" }); continue; }
    if (h.worker_id !== w.id) { results.push({ ref: it.ref, received: it.received, ok: false, message: "Bukan order worker ini" }); continue; }
    // Rate backfill = aturan kiriman biasa (snapshot + penalti telat instant/special).
    let rate = Number(h.worker_rate_snap) || 0;
    let late = false;
    if (h.product_type === "instant" || h.product_type === "special") {
      const start = h.assigned_at || h.created_at;
      const pd = L.pausedDays(logs, start, new Date());
      ({ rate, late } = L.effectiveRate({ productType: h.product_type, rate, deliveredAt: new Date(), startedAt: start, deadlineDays: deadlineDaysFor(st, h.product_type), paused: pd, penaltyPer100: st.penalty }));
    }
    rate = L.deliveryRateFor(h, rate);
    const { data, error } = await supabase.rpc("heart_set_received", {
      p_order: id, p_worker: w.id, p_received: it.received, p_rate: rate, p_late: late,
      p_sky_day: skyDay, p_by: isUuid(actor?.user_id) ? actor.user_id : null, p_dry_run: dry,
    });
    if (error) { results.push({ ref: it.ref, received: it.received, ok: false, message: `Gagal: ${String(error.message).slice(0, 120)}` }); continue; }
    const okRow = !!data?.ok && data?.code !== "no_change";
    results.push({
      ref: it.ref,
      order_id: id,
      received: it.received,
      ok: okRow,
      skipped: !okRow,
      sent_before: data?.sent ?? h.sent,
      qty: data?.qty ?? h.qty,
      diff: data?.diff ?? 0,
      new_status: data?.new_status || data?.queue_status || h.queue_status,
      kind: data?.diff > 0 ? "backfill" : data?.diff < 0 ? "over_log" : "status",
      unlogged: data?.unlogged || 0,
      message: okRow ? undefined : SET_RECEIVED_MSG[data?.code] || "Ditolak",
    });
    if (okRow && !dry) {
      await audit(actor, "heart_admin", "heart_set_received", id, { sent: data.sent, queue_status: data.queue_status }, { sent: data.received, queue_status: data.new_status, diff: data.diff, worker: w.name });
      if (data.new_status === "done" && data.queue_status !== "done") await finishOrder(id, actor, "heart_admin");
      if (data.queue_status === "done" && data.new_status !== "done") await supabase.from("orders").update({ status: "fulfilling", fulfilled_at: null }).eq("id", id).eq("status", "done");
    }
  }
  const n = results.filter((r) => r.ok).length;
  const label = dry ? "Pratinjau" : "Set received";
  return ok(`${label}: ${n} order berubah, ${results.length - n} dilewati`, { dry_run: dry, worker: w.name, results });
}

// Hapus worker permanen (RPC atomik heart_worker_delete). PIN dicek di web;
// di sini wajib ketik ulang nama worker.
async function workerDelete(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  if (String(p.confirm_name || "").trim() !== w.name) return refuse("Ketik nama worker persis untuk konfirmasi.", 400);
  const { data, error } = await supabase.rpc("heart_worker_delete", { p_worker: w.id, p_by: isUuid(actor?.user_id) ? actor.user_id : null });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  if (!data?.ok) {
    const msg = {
      not_found: "Worker tidak ditemukan",
      still_active: "Nonaktifkan / resign worker dulu sebelum dihapus.",
      active_orders: `Masih ada ${data?.count || "?"} order aktif.`,
      has_history: "Worker punya riwayat order/kiriman/payroll — tidak bisa dihapus permanen. Pakai Nonaktifkan atau Resign supaya laporan tetap utuh.",
    }[data?.code] || "Ditolak";
    return refuse(msg, 409);
  }
  await audit(actor, "heart_admin", "heart_worker_delete", null, { worker: w.name, status: w.status }, null);
  return ok(`Worker ${w.name} dihapus permanen.`);
}

// ═══ ADMIN ACTIONS (dipanggil dari /admin/action, action "heart_*") ═══
export const HEART_ADMIN_ACTIONS = {
  heart_run_router: (_p, a) => runRouter(a),
  heart_release_preorders: (_p, a) => releasePreOrders(a),
  heart_reassign: (p, a) => reassign(p, a),
  heart_split: (p, a) => reassign(p, a, { split: true }),
  heart_refund_full: (p, a) => refundFull(p, a),
  heart_refund_reject: (p, a) => refundReject(p, a),
  heart_adjust_delivery: (p, a) => adjustDelivery(null, p, a, "heart_admin"),
  heart_void_delivery: (p, a) => adjustDelivery(null, { ...p, actual: 0, reason: p.reason || "Void (admin)" }, a, "heart_admin"),
  heart_send_hearts: (p, a) => adminAsHolder(sendHearts, p, a),
  heart_send_today: (p, a) => adminAsHolder(sendToday, p, a),
  // Tambal: kiriman susulan hari terlewat (khusus admin; TIDAK ada di HEART_WORKER_ACTIONS).
  heart_tambal_info: (p) => tambalInfo(p),
  heart_tambal: (p, a) => tambal(p, a),
  heart_worker_create: (p, a) => workerCreate(p, a),
  heart_worker_update: (p, a) => workerUpdate(p, a),
  heart_worker_status: (p, a) => adminSetWorkStatus(p, a),
  heart_resign_start: (p, a) => resignStart(p, a),
  heart_resign_migrate: (p, a) => resignMigrate(p, a),
  heart_resign_finalize: (p, a) => resignFinalize(p, a),
  heart_finance_add: (p, a) => financeAdd(p, a),
  heart_finance_void: (p, a) => financeVoid(p, a),
  heart_mark_paid: (p, a) => markPaid(p, a),
  // Rincian upah per order satu worker per bulan (admin; sama dengan tab Upah worker).
  heart_payroll_detail: async (p) => {
    const w = await loadWorker(p.worker_id);
    if (!w) return refuse("Worker tidak ditemukan", 404);
    return workerPayrollDetail(w, p, { admin: true });
  },
  heart_payroll: async (p) => {
    const w = await loadWorker(p.worker_id);
    if (!w) return refuse("Worker tidak ditemukan", 404);
    return ok("payroll", { worker: w.name, months: await computePayroll(w.id) });
  },
  heart_check_consistency: () => checkConsistency(),
  heart_cancel: (p, a) => cancelOrder(p, a),
  heart_edit: (p, a) => editOrder(p, a),
  heart_worker_disable: (p, a) => workerDisable(p, a),
  heart_worker_enable: (p, a) => workerEnable(p, a),
  heart_setting_set: (p, a) => settingSet(p, a),
  heart_blacklist_add: (p, a) => blacklistAdd(p, a),
  heart_blacklist_remove: (p, a) => blacklistRemove(p, a),
  heart_price_set: (p, a) => priceSet(p, a),
  heart_bulk_set_received: (p, a) => bulkSetReceived(p, a),
  heart_worker_delete: (p, a) => workerDelete(p, a),
  // Mode bayangan / login worker
  heart_shadow_sync: async (_p, a) => {
    const S = await import("./shadow.js");
    const r = await S.runShadowSync({ label: "admin", actor: a });
    return r.ok ? ok(r.message, r.data) : refuse(r.message, 502);
  },
  heart_shadow_status: async () => ok("shadow", await (await import("./shadow.js")).shadowStatus(supabase)),
  heart_whitelist_set: (p, a) => whitelistSet(p, a),
};

// Pasang/ganti email Google login untuk worker yang SUDAH ada (mis. hasil
// sinkron mode bayangan). Tidak mengubah limit/status/upah. Email kosong =
// cabut whitelist (role worker yang sudah diklaim tetap dicabut juga).
async function whitelistSet(p, actor) {
  const w = await loadWorker(p.worker_id);
  if (!w) return refuse("Worker tidak ditemukan", 404);
  if (w.status !== "active") return refuse("Hanya worker aktif yang bisa diberi akses login.");
  const email = normEmail(p.email);
  const { data: cur } = await supabase.from("heart_worker_whitelist").select("email, claimed_user_id").eq("worker_id", w.id).maybeSingle();
  if (!email) {
    if (!cur) return refuse("Belum ada email login.", 400);
    await supabase.from("heart_worker_whitelist").delete().eq("worker_id", w.id);
    if (w.user_id) {
      await supabase.from("user_roles").delete().eq("user_id", w.user_id).eq("role", "worker");
      await supabase.from("heart_workers").update({ user_id: null }).eq("id", w.id);
    }
    await audit(actor, "heart_admin", "heart_whitelist_set", null, { worker: w.name, email: cur.email }, { worker: w.name, email: null });
    return ok(`Akses login ${w.name} dicabut.`);
  }
  if (!EMAIL_RE.test(email)) return refuse("Email Google tidak valid", 400);
  if (cur?.email === email) return ok("Tidak ada perubahan");
  const { data: taken } = await supabase.from("heart_worker_whitelist").select("worker_id").eq("email", email).maybeSingle();
  if (taken && taken.worker_id !== w.id) return refuse("Email sudah dipakai worker lain.");
  const joki = await emailTakenByJoki(email);
  if (joki) return refuse(joki);
  if (cur) {
    // Ganti email: ikatan akun lama dilepas supaya hanya email baru yang bisa klaim.
    await supabase.from("heart_worker_whitelist").delete().eq("worker_id", w.id);
    if (w.user_id) {
      await supabase.from("user_roles").delete().eq("user_id", w.user_id).eq("role", "worker");
      await supabase.from("heart_workers").update({ user_id: null }).eq("id", w.id);
    }
  }
  const { error } = await supabase.from("heart_worker_whitelist").insert({ email, worker_id: w.id, created_by: isUuid(actor?.user_id) ? actor.user_id : null });
  if (error) return refuse(`Gagal: ${String(error.message).slice(0, 160)}`);
  await supabase.from("heart_workers").update({ email }).eq("id", w.id);
  await audit(actor, "heart_admin", "heart_whitelist_set", null, { worker: w.name, email: cur?.email || null }, { worker: w.name, email });
  return ok(`${w.name} bisa login panel worker dengan ${email}.`);
}
