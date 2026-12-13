// ═══════════════════════════════════════════════════════════
// Peringatan admin (pengganti pesan notifyAdmin di Telegram).
//
// Setiap notifyAdmin() sekarang SELALU dicatat ke tabel admin_alerts
// (tampil di skyra.id/admin/peringatan + badge di Beranda), lalu baru
// dikirim ke Telegram kalau bot masih menyala (TG_BOT_ENABLED).
// Level "important" juga dikirim sebagai notif HP (Web Push).
// Halaman panel hanya untuk role administrator (owner).
// ═══════════════════════════════════════════════════════════

import { supabase } from "./supabase.js";
import { pushAlert } from "./admin-push.js";

const ENTITIES = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&amp;": "&" };

// HTML Telegram (<b>, <code>, <i>, <pre>, <a>) → teks biasa untuk panel.
export function stripTgHtml(text) {
  return String(text ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|quot|#39|amp);/g, (m) => ENTITIES[m] || m)
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

// Tebak jenis peringatan dari isi pesan (dipakai kalau pemanggil tidak memberi meta.kind).
export function guessKind(plain) {
  const t = plain.toLowerCase();
  if (t.includes("client error")) return "client_error";
  if (t.includes("price guard") || t.includes("modal uniplay")) return "price_guard";
  if (t.includes("qris gopay") || t.includes("gopay")) return "gopay";
  if (t.includes("ipaymu")) return "ipaymu";
  if (t.includes("reconcile")) return "reconcile";
  if (t.includes("uniplay")) return "uniplay";
  if (t.includes("gifter")) return "gifter";
  if (t.includes("order failed")) return "order_failed";
  return "lainnya";
}

// Jenis yang cukup dicatat (tanpa notif HP).
const INFO_KINDS = new Set(["client_error", "reconcile", "gifter_changed", "gopay_auto_ok"]);

export function classify(plain, meta = {}) {
  const kind = meta.kind || guessKind(plain);
  let level = meta.level;
  if (!level) {
    if (INFO_KINDS.has(kind)) level = "info";
    else if (kind === "gopay" && plain.startsWith("✅")) level = "info";
    else level = "important";
  }
  return { kind, level: level === "info" ? "info" : "important" };
}

function extractOrderCode(plain) {
  const m = plain.match(/\b(SKY-\d{8}-[A-Z0-9]{6}|[A-Z]{2,6}-\d{6}-[A-Z0-9]{4})\b/);
  return m ? m[1] : null;
}

// Panel & notif HP tidak boleh memuat angka modal/laba/biaya supplier
// (admin tidak melihat modal). Angka Rp di baris modal/laba/cost disamarkan.
const SENSITIVE_RP = /((?:modal|laba|profit|cost|biaya supplier)[^\n]*?)Rp\s?[\d.,]+/gi;
export function scrubSensitive(plain) {
  // Satu lintasan global: hanya angka Rp PERTAMA setelah kata modal/laba/cost
  // pada tiap kemunculan yang disamarkan (harga jual tetap tampil).
  return String(plain ?? "").replace(SENSITIVE_RP, "$1(disembunyikan)");
}

// Alasan gagal dari price guard (fulfill.js) — sudah diumumkan oleh
// notifyAdmin kind price_guard, jadi notifyFailed tidak mencatat ulang.
export function isPriceGuardReason(reason) {
  return /^(price guard: )?UniPlay cost Rp /.test(String(reason || ""));
}

// Catat peringatan; tidak pernah melempar error (pemanggil tetap jalan).
// meta.panelText (opsional): teks khusus panel/notif HP, menggantikan text
// (dipakai bila pesan Telegram memuat data yang tidak boleh tampil di panel).
export async function recordAlert(text, meta = {}, deps = {}) {
  const db = deps.supabase || supabase;
  const push = deps.pushAlert || pushAlert;
  const plain = scrubSensitive(stripTgHtml(meta.panelText ?? text));
  if (!plain) return { skipped: "empty" };
  const { kind, level } = classify(plain, meta);
  const lines = plain.split("\n").map((l) => l.trim()).filter(Boolean);
  const title = (meta.title || lines[0] || "Peringatan").slice(0, 160);
  const body = (lines.slice(meta.title ? 0 : 1).join("\n") || "").slice(0, 4000);
  const orderCode = meta.orderCode || extractOrderCode(plain);
  try {
    const { error } = await db.from("admin_alerts").insert({ kind, level, title, body: body || null, order_code: orderCode });
    if (error) console.warn("[alerts] simpan gagal:", error.message);
  } catch (e) {
    console.warn("[alerts] simpan error:", e?.message || e);
  }
  if (level === "important") {
    try {
      await push({
        title: `⚠️ ${title}`.slice(0, 120),
        body: (body || plain).slice(0, 180),
        url: orderCode ? `/admin/order?code=${encodeURIComponent(orderCode)}` : "/admin/peringatan",
        tag: `alert-${kind}-${orderCode || Date.now()}`,
      });
    } catch (e) {
      console.warn("[alerts] push gagal:", e?.message || e);
    }
  }
  return { kind, level, title, orderCode };
}
