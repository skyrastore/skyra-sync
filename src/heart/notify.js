// ═══════════════════════════════════════════════════════════
// Notifikasi bot Heart LAMA (terpisah dari bot owner skyra-sync).
// Token hanya dari env HEART_TG_TOKEN (tidak pernah ditulis di kode/log).
// Grup owner Heart: HEART_TG_OWNER_CHAT_ID. Grup worker: heart_workers.tg_chat_id.
// Addendum #2: WA pembeli ikut di notif worker (tidak dimask). Email TIDAK dikirim (tahap 2 #7).
// ═══════════════════════════════════════════════════════════

import { heartShadow } from "./enabled.js";
import { EMAIL_LIKE } from "./logic.js";

const API = "https://api.telegram.org";

export function heartTgConfigured() {
  return !!process.env.HEART_TG_TOKEN;
}

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry 3x dengan backoff (0,5 dtk → 1,5 dtk; hormati retry_after 429).
// Hanya diulang untuk error jaringan / 429 / 5xx — 4xx lain (chat salah,
// HTML rusak) tidak akan berhasil walau diulang. Token tidak pernah di-log.
export async function call(method, body, { attempts = 3, fetchImpl = fetch, delays = [500, 1500] } = {}) {
  // Mode bayangan: bot Heart lama masih dipakai sistem lama → sistem baru diam.
  if (heartShadow()) return { ok: false, skipped: true, shadow: true };
  const token = process.env.HEART_TG_TOKEN;
  if (!token) return { ok: false, skipped: true };
  let last = { ok: false };
  for (let i = 0; i < attempts; i++) {
    let retryAfter = null;
    try {
      const r = await fetchImpl(`${API}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (j.ok) return j;
      last = j;
      const st = Number(j.error_code || r.status || 0);
      if (st && st < 500 && st !== 429) {
        console.warn(`[heart-tg] ${method} gagal: ${j.description || st}`);
        return j;
      }
      retryAfter = j?.parameters?.retry_after ? Math.min(Number(j.parameters.retry_after), 10) * 1000 : null;
      console.warn(`[heart-tg] ${method} gagal (percobaan ${i + 1}/${attempts}): ${j.description || st}`);
    } catch (e) {
      last = { ok: false };
      console.warn(`[heart-tg] ${method} error (percobaan ${i + 1}/${attempts}): ${e?.message || e}`);
    }
    if (i < attempts - 1) await sleep(retryAfter ?? delays[Math.min(i, delays.length - 1)] ?? 1000);
  }
  return last;
}

export async function sendHeart(chatId, html) {
  if (!chatId) return { ok: false, skipped: true };
  const j = await call("sendMessage", { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true });
  return { ok: !!j.ok, messageId: j?.result?.message_id || null };
}

export async function deleteHeartMessage(chatId, messageId) {
  if (!chatId || !messageId) return;
  await call("deleteMessage", { chat_id: chatId, message_id: messageId });
}

// Peringatan owner Heart juga masuk admin panel (Lainnya › Peringatan + notif HP),
// karena owner tidak memakai Telegram lagi. Telegram grup owner tetap dikirim kalau diisi.
export async function notifyHeartOwner(html) {
  try {
    const { recordAlert } = await import("../admin-alerts.js");
    await recordAlert(html, { kind: "heart", level: "important" });
  } catch (e) {
    console.warn("[heart] catat peringatan panel gagal:", e?.message || e);
  }
  return sendHeart(process.env.HEART_TG_OWNER_CHAT_ID || "", html);
}

// Link panel worker di setiap notif (DESIGN §5: "link ke /worker").
export function workerPanelUrl() {
  return `${String(process.env.PUBLIC_SITE_URL || "https://skyra.id").replace(/\/$/, "")}/worker`;
}

const PRODUCT_LABEL = { instant: "Heart Instant", special: "Heart Special", reguler: "Heart Reguler", event: "Heart Event" };

function fmtTimeWib(d = new Date()) {
  return new Intl.DateTimeFormat("id-ID", { timeZone: "Asia/Jakarta", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

// Port notifyWorkerAssignedTelegram (NEW/REORDER/SPLIT/EVENT). Beda: kontak
// TIDAK dimask (addendum #2). Email pembeli tidak dikirim ke grup worker (tahap 2 #7).
export function buildAssignMessage({ order, heart, kind = "new", qtyOverride = null, prevCode = null }) {
  const title = kind === "split" ? "<b>SPLIT ORDER</b> 🔀" : heart.product_type === "event" ? "<b>🎉 EVENT ORDER</b>" : kind === "reorder" ? "<b>REORDER</b> 🔁" : "<b>NEW ORDER</b> 🎉";
  const lines = [title, ""];
  lines.push(`Nama — <b>${esc(heart.customer_name || "-")}</b>`);
  lines.push(`Order — <code>${esc(order.order_code)}</code>${heart.legacy_record_id ? ` (lama <code>${esc(heart.legacy_record_id)}</code>)` : ""}`);
  if (prevCode) lines.push(`Previous — <code>${esc(prevCode)}</code>`);
  // Urutan lama dipertahankan (nomor checkout dulu, baru kontak Heart); email tidak pernah ikut.
  const wa = [order.phone, heart.contact].map((v) => String(v || "").trim()).find((c) => c && !EMAIL_LIKE.test(c));
  lines.push(`WhatsApp — ${esc(wa || "—")}`);
  lines.push("");
  const qty = qtyOverride ?? heart.qty;
  if (heart.product_type === "event") {
    const days = heart.event_days || 0;
    const daily = heart.daily_limit || 0;
    lines.push(`🎉 ${esc(order.product_name || "Event")}`);
    lines.push(`<b>${days}</b> hari × <b>${daily}</b> heart/hari = <b>${Number(qty).toLocaleString("id-ID")}</b> heart`);
  } else {
    lines.push(`${PRODUCT_LABEL[heart.product_type] || heart.product_type} x${qty}`);
  }
  const all = heart.friend_codes || [];
  const codes = all.filter((c) => c !== "ALREADY_FRIENDS");
  if (all.includes("ALREADY_FRIENDS")) lines.push("🤝 <b>Already friends</b> (tanpa kode — cari pakai nama Sky)");
  if (codes.length > 1) lines.push("Code:\n" + codes.map((c, i) => `${i + 1}. <code>${esc(c)}</code>`).join("\n"));
  else if (codes.length) lines.push(`Code — <code>${esc(codes[0])}</code>`);
  if (heart.customer_note) lines.push(`\n📝 Notes — <i>${esc(String(heart.customer_note).slice(0, 200))}</i>`);
  lines.push(`\n<i>${esc(fmtTimeWib())} WIB</i>`);
  lines.push(`🔗 Panel: ${esc(workerPanelUrl())}`);
  return lines.join("\n");
}

export function buildDailyReminder(workerName, items, addBot = []) {
  const lines = [`⏰ <b>Reset Sky</b> — ${esc(workerName)}`];
  if (addBot.length) {
    // Paling atas: tanpa add bot, kiriman harian tidak bisa jalan.
    lines.push(`🤖 <b>Belum add bot: ${addBot.length}</b> — add dulu, lalu tandai di panel`);
    for (const it of addBot.slice(0, 20)) lines.push(`• <code>${esc(it.order_code)}</code> ${esc(it.customer_name || "")} — ${it.qty} heart`);
    if (addBot.length > 20) lines.push(`… +${addBot.length - 20} lagi (lihat panel)`);
    lines.push("");
  }
  lines.push(`Order reguler/event yang perlu dikirim hari ini: <b>${items.length}</b>`, "");
  for (const it of items.slice(0, 40)) {
    lines.push(`• <code>${esc(it.order_code)}</code> ${esc(it.customer_name || "")} — ${it.sent}/${it.qty}, kirim ${it.daily}`);
  }
  if (items.length > 40) lines.push(`… +${items.length - 40} lagi (lihat panel)`);
  lines.push("", `🔗 Panel: ${esc(workerPanelUrl())}`);
  return lines.join("\n");
}
