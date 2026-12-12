// ═══════════════════════════════════════════════════════════
// Notifikasi bot Heart LAMA (terpisah dari bot owner skyra-sync).
// Token hanya dari env HEART_TG_TOKEN (tidak pernah ditulis di kode/log).
// Grup owner Heart: HEART_TG_OWNER_CHAT_ID. Grup worker: heart_workers.tg_chat_id.
// Addendum #2: kontak pembeli (WA wajib, email bila ada) ikut di notif worker.
// ═══════════════════════════════════════════════════════════

const API = "https://api.telegram.org";

export function heartTgConfigured() {
  return !!process.env.HEART_TG_TOKEN;
}

export function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function call(method, body) {
  const token = process.env.HEART_TG_TOKEN;
  if (!token) return { ok: false, skipped: true };
  try {
    const r = await fetch(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) console.warn(`[heart-tg] ${method} gagal: ${j.description || r.status}`);
    return j;
  } catch (e) {
    console.warn(`[heart-tg] ${method} error: ${e?.message || e}`);
    return { ok: false };
  }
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

export function notifyHeartOwner(html) {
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
// TIDAK dimask (addendum #2) dan email ditampilkan bila ada.
export function buildAssignMessage({ order, heart, kind = "new", qtyOverride = null, prevCode = null }) {
  const title = kind === "split" ? "<b>SPLIT ORDER</b> 🔀" : heart.product_type === "event" ? "<b>🎉 EVENT ORDER</b>" : kind === "reorder" ? "<b>REORDER</b> 🔁" : "<b>NEW ORDER</b> 🎉";
  const lines = [title, ""];
  lines.push(`Nama — <b>${esc(heart.customer_name || "-")}</b>`);
  lines.push(`Order — <code>${esc(order.order_code)}</code>${heart.legacy_record_id ? ` (lama <code>${esc(heart.legacy_record_id)}</code>)` : ""}`);
  if (prevCode) lines.push(`Previous — <code>${esc(prevCode)}</code>`);
  lines.push(`WhatsApp — ${esc(order.phone || heart.contact || "-")}`);
  if (order.email) lines.push(`Email — ${esc(order.email)}`);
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

export function buildDailyReminder(workerName, items) {
  const lines = [`⏰ <b>Reset Sky</b> — ${esc(workerName)}`, `Order reguler/event yang perlu dikirim hari ini: <b>${items.length}</b>`, ""];
  for (const it of items.slice(0, 40)) {
    lines.push(`• <code>${esc(it.order_code)}</code> ${esc(it.customer_name || "")} — ${it.sent}/${it.qty}, kirim ${it.daily}`);
  }
  if (items.length > 40) lines.push(`… +${items.length - 40} lagi (lihat panel)`);
  lines.push("", `🔗 Panel: ${esc(workerPanelUrl())}`);
  return lines.join("\n");
}
