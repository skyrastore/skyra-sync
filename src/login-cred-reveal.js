// ═══════════════════════════════════════════════════════════
// Admin panel "Lihat password/kode" (order login) → POST /admin/action
// { action: "login_cred_reveal", order_id }. HMAC bridge sudah dicek di admin-api.js
// (pemanggil = /api/admin/order/secret yang sudah memverifikasi sesi administrator).
//
// Pola sama dengan Joki Sky revealFor: cek status order → CATAT DULU di admin_audit_log
// (gagal mencatat = tidak dibuka) → dekripsi di sini. Respons TIDAK di-log oleh pemanggil.
// ═══════════════════════════════════════════════════════════

import { isSecretKey, isLiveSecretValue, isLoginCipherText, loginCredConfigured, revealCustomData } from "./login-cred.js";

const ACTIVE = new Set(["paid", "fulfilling"]);

export async function revealLoginCred(orderId, actor, { db, env = process.env } = {}) {
  const { data: o, error } = await db.from("orders").select("id, status, game_slug, custom_data").eq("id", orderId).maybeSingle();
  if (error) return { status: 500, ok: false, message: "Gagal memuat order" };
  if (!o) return { status: 404, ok: false, message: "Order tidak ditemukan" };
  if (!ACTIVE.has(String(o.status))) return { status: 409, ok: false, message: "Hanya untuk order yang sedang diproses" };
  const cd = o.custom_data && typeof o.custom_data === "object" ? o.custom_data : {};
  const fields = Object.keys(cd).filter((k) => isSecretKey(k) && isLiveSecretValue(cd[k]));
  if (!fields.length) return { status: 404, ok: false, message: "Tidak ada password/kode di order ini" };
  const sealed = fields.some((k) => isLoginCipherText(cd[k]));
  if (sealed && !loginCredConfigured(env)) return { status: 503, ok: false, message: "Kunci password belum dipasang di VPS" };
  const { error: auditErr } = await db.from("admin_audit_log").insert({
    admin_user_id: actor?.user_id || null,
    admin_label: actor?.label || "panel",
    source: "panel",
    action: "view_secret",
    order_id: o.id,
    before: null,
    after: { fields, encrypted: sealed },
  });
  if (auditErr) return { status: 500, ok: false, message: "Gagal mencatat akses — coba lagi" };
  const { secrets, failed } = revealCustomData(cd, o.game_slug, env);
  return { status: 200, ok: true, message: failed ? `${failed} nilai tidak bisa dibuka` : "ok", data: { secrets } };
}
