// ═══════════════════════════════════════════════════════════
// Notifikasi Joki (Sky) — bot Telegram Joki ke grup worker + peringatan owner.
// Token hanya dari env JOKI_TG_TOKEN (tidak pernah ditulis di kode/log).
// Grup worker: jsky_workers.tg_chat_id. Owner TIDAK memakai Telegram (DESIGN §0.4):
// peringatan owner → recordAlert (admin panel › Peringatan + notif HP), Telegram
// owner hanya bila JOKI_TG_OWNER_CHAT_ID diisi.
// Isi notif worker: kontak DIMASK (port _jokiTgMaskContact), TANPA kredensial,
// TANPA harga jual; link panel /worker/joki. Mode bayangan → diam total.
// ═══════════════════════════════════════════════════════════

import { jokiShadow } from "./enabled.js";
import { maskContact, cleanNotes, workerContact } from "./logic.js";
import { giftLabel } from "./logic.js";

const API = "https://api.telegram.org";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const jokiTgConfigured = (env = process.env) => !!env.JOKI_TG_TOKEN;
export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Retry 3x (jaringan / 429 / 5xx). 4xx lain tidak diulang. Token tidak pernah di-log.
export async function call(method, body, { attempts = 3, fetchImpl = fetch, delays = [500, 1500], env = process.env } = {}) {
  if (jokiShadow(env)) return { ok: false, skipped: true, shadow: true };
  const token = env.JOKI_TG_TOKEN;
  if (!token) return { ok: false, skipped: true };
  let last = { ok: false };
  for (let i = 0; i < attempts; i++) {
    let retryAfter = null;
    try {
      const r = await fetchImpl(`${API}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) return j;
      last = j;
      const st = Number(j.error_code || r.status || 0);
      if (st && st < 500 && st !== 429) {
        console.warn(`[joki-tg] ${method} gagal: ${j.description || st}`);
        return j;
      }
      retryAfter = j?.parameters?.retry_after ? Math.min(Number(j.parameters.retry_after), 10) * 1000 : null;
    } catch (e) {
      last = { ok: false };
      console.warn(`[joki-tg] ${method} error (percobaan ${i + 1}/${attempts}): ${e?.message || e}`);
    }
    if (i < attempts - 1) await sleep(retryAfter ?? delays[Math.min(i, delays.length - 1)] ?? 1000);
  }
  return last;
}

export async function sendJoki(chatId, html, opts = {}) {
  if (!chatId) return { ok: false, skipped: true };
  const j = await call("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true }, opts);
  return { ok: !!j.ok, messageId: j?.result?.message_id || null };
}
export async function deleteJokiMessage(chatId, messageId, opts = {}) {
  if (!chatId || !messageId) return;
  await call("deleteMessage", { chat_id: chatId, message_id: messageId }, opts);
}

/** Peringatan owner → panel (Peringatan + notif HP) + Telegram owner opsional. */
export async function notifyJokiOwner(html, meta = {}, deps = {}) {
  try {
    const rec = deps.recordAlert || (await import("../admin-alerts.js")).recordAlert;
    await rec(html, { kind: "joki", level: "important", ...meta });
  } catch (e) {
    console.warn("[joki] catat peringatan panel gagal:", e?.message || e);
  }
  const env = deps.env || process.env;
  return env.JOKI_TG_OWNER_CHAT_ID ? sendJoki(env.JOKI_TG_OWNER_CHAT_ID, html, { env }) : { ok: false, skipped: true };
}

export function workerPanelUrl(env = process.env) {
  return `${String(env.PUBLIC_SITE_URL || "https://skyra.id").replace(/\/$/, "")}/worker/joki`;
}

function fmtTimeWib(d = new Date()) {
  return new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

/**
 * Port notifyWorkerAssignedJoki (NEW / REORDER / SPLIT, + IN RUSH). Kontak dimask,
 * tanpa kredensial (hanya metode login), tanpa harga jual. Upah rush ditampilkan seperti lama.
 */
export function buildAssignMessage({ order, j, kind = "new", prevCode = null, split = null, now = new Date(), env = process.env }) {
  const rush = j.inrush ? " ⚡ IN RUSH" : "";
  const title = (kind === "split" ? "<b>SPLIT ORDER</b> 🔀" : kind === "reorder" ? "<b>REORDER</b> 🔁" : "<b>NEW ORDER</b> 🎉") + rush;
  const lines = [title, ""];
  lines.push(`Nama — <b>${esc(j.customer_name || "-")}</b>`);
  lines.push(`Order — <code>${esc(order?.order_code || "")}</code>${j.legacy_record_id ? ` (lama <code>${esc(j.legacy_record_id)}</code>)` : ""}`);
  if (prevCode) lines.push(`Previous — <code>${esc(prevCode)}</code>`);
  if (split?.remaining) lines.push(`Sisa — <b>${split.remaining}/${split.total} slot</b>`);
  // Kontak aman-worker (sama dengan panel): email pembeli tidak pernah ke grup worker, walau dimask.
  const wc = workerContact(j, order || {});
  lines.push(`Contact — ${wc ? esc(maskContact(wc)) : "—"}`);
  const sched = j.schedule === "before" ? "Before Reset (today)" : "After Reset (setelah reset Sky)";
  lines.push(`⏰ Schedule — <b>${esc(sched)}</b>`);
  lines.push("");
  lines.push(esc(j.product_label || ""));
  if ((j.promo_gifts || []).length) lines.push(`🎁 <b>BONUS SERVICE</b>: ${esc(giftLabel(j.promo_gifts))} (gratis untuk customer, di luar payroll)`);
  lines.push(j.login_method === "gandeng" ? "Via Carry (friend code di panel)" : `Via Login${j.login_platform ? ` — ${esc(j.login_platform)}` : ""} (lihat password di panel)`);
  const note = cleanNotes(j.customer_note || "");
  if (note) lines.push(`\n📝 Notes — <i>${esc(note.length > 200 ? `${note.slice(0, 197)}...` : note)}</i>`);
  if (j.inrush) {
    const rw = Number(j.rush_bonus_idr) || 0;
    const tot = Number(j.worker_cost_snap) || 0;
    if (rw > 0 && tot > 0) {
      const rp = (n) => `Rp ${Number(n).toLocaleString("id-ID")}`;
      lines.push(`\n⚡ <b>IN RUSH ORDER</b> — prioritas kerja hari pertama\n💰 Earning: Base ${rp(Math.max(0, tot - rw))} + Rush ${rp(rw)} = <b>${rp(tot)}</b>`);
    } else lines.push("\n⚡ <b>IN RUSH ORDER</b> — prioritas kerja hari pertama\n<i>Rate +5k sudah termasuk di base earning</i>");
  }
  lines.push(`\n<i>${esc(fmtTimeWib(now))} WIB</i>`);
  lines.push(`🔗 Panel: ${esc(workerPanelUrl(env))}`);
  return lines.join("\n");
}

export function buildCancelMessage(orderCode) {
  return `❌ Order <code>${esc(orderCode)}</code> dibatalkan admin. Tidak perlu dikerjakan.`;
}
