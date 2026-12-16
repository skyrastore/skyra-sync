#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// Kirim (ulang) email "Order completed" ke pembeli secara manual.
//
// Jalankan dari folder repo di VPS:
//   node scripts/kirim-email.mjs <ORDER_CODE> [KODE]
//   node scripts/kirim-email.mjs <ORDER_CODE> [KODE] --dry   # coba dulu, tidak mengirim
//
//  - KODE (opsional) = kode voucher / token PLN ASLI. Disimpan ke order
//    (custom_data.result_code) supaya tampil di halaman order pembeli, lalu
//    ikut di email.
//  - Order harus berstatus "done" dan punya email yang valid.
//  - --dry: tidak menyimpan apa pun dan tidak mengirim; hanya menampilkan
//    subjek + isi email (teks).
//
// Env (sama dengan service): SUPABASE_URL, SUPABASE_SERVICE_KEY,
// RESEND_API_KEY, MAIL_FROM, MAIL_REPLY_TO, MAIL_SUPPORT_WA.
// Kunci API tidak pernah ditampilkan.
// ═══════════════════════════════════════════════════════════

import { buildEmail, cleanEmail, DEFAULT_SUPPORT_WA } from "../src/buyer-email.js";

const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_FROM = "Skyra Store <no-reply@skyra.id>"; // sama dengan src/email-outbox.js
const DEFAULT_REPLY_TO = "support@skyra.id";
const ORDER_COLS = "id, order_code, status, email, game_slug, game_name, product_name, qty, total_idr, custom_data, email_done_sent_at";

export const USAGE =
  "Cara pakai:\n" +
  "  node scripts/kirim-email.mjs <ORDER_CODE> [KODE]\n" +
  "  node scripts/kirim-email.mjs <ORDER_CODE> [KODE] --dry   (coba dulu, tidak mengirim)\n" +
  "  node scripts/kirim-email.mjs <ORDER_CODE> <KODE> --ganti (menimpa kode yang sudah tersimpan)\n" +
  "Contoh:\n" +
  "  node scripts/kirim-email.mjs SKY-20261216-ABC123\n" +
  "KODE = kode voucher / token PLN asli (opsional). Order harus sudah berstatus done.";

// Tulisan contoh yang sering ikut tersalin sebagai KODE.
const PLACEHOLDER_RE = /KODE|DI-SINI|ASLI|XXXX|CONTOH/i;
export const looksLikePlaceholder = (kode) => PLACEHOLDER_RE.test(String(kode ?? ""));

// argv = process.argv.slice(2). Murni: tanpa I/O.
// → { ok: true, orderCode, kode|null, dry } atau { ok: false, error: "usage"|"placeholder", message }
export function parseArgs(argv) {
  const args = (Array.isArray(argv) ? argv : []).map((a) => String(a ?? "").trim()).filter(Boolean);
  const flags = args.filter((a) => a.startsWith("--"));
  const pos = args.filter((a) => !a.startsWith("--"));
  const unknown = flags.filter((f) => f !== "--dry" && f !== "--ganti");
  if (unknown.length) return { ok: false, error: "usage", message: `Opsi tidak dikenal: ${unknown.join(" ")}\n${USAGE}` };
  if (pos.length < 1 || pos.length > 2) return { ok: false, error: "usage", message: USAGE };
  const kode = pos.length === 2 ? pos[1] : null;
  if (kode !== null && looksLikePlaceholder(kode)) {
    return { ok: false, error: "placeholder", message: "STOP: kode masih tulisan contoh, bukan kode asli. Ganti dengan kode voucher/token yang sebenarnya lalu jalankan lagi." };
  }
  return { ok: true, orderCode: pos[0].toUpperCase(), kode, dry: flags.includes("--dry"), ganti: flags.includes("--ganti") };
}

// "john@gmail.com" → "j***@gmail.com" (untuk ditampilkan di terminal).
export function maskEmail(email) {
  const e = String(email ?? "").trim();
  const at = e.lastIndexOf("@");
  if (at < 1) return "***";
  return `${e.slice(0, 1)}***${e.slice(at)}`;
}

export const resultTypeFor = (gameSlug) => (String(gameSlug || "") === "ppob-token-pln" ? "pln_token" : "voucher_code");

// custom_data baru setelah KODE dimasukkan (objek baru; isi lain dipertahankan).
export function mergeResultCode(customData, kode, gameSlug) {
  const base = customData && typeof customData === "object" && !Array.isArray(customData) ? customData : {};
  return { ...base, result_code: String(kode), result_type: resultTypeFor(gameSlug) };
}

const stop = (msg) => {
  console.error(msg);
  process.exit(1);
};

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.ok) stop(a.message);

  // dotenv dulu, baru supabase.js (yang membaca env saat di-import).
  await import("dotenv/config");
  const apiKey = String(process.env.RESEND_API_KEY || "").trim();
  if (!apiKey) stop("STOP: RESEND_API_KEY belum diisi di .env VPS.");
  const { supabase } = await import("../src/supabase.js");

  const { data: order, error } = await supabase.from("orders").select(ORDER_COLS).eq("order_code", a.orderCode).maybeSingle();
  if (error) stop(`GAGAL membaca order: ${error.message}`);
  if (!order) stop(`STOP: order ${a.orderCode} tidak ditemukan. Cek lagi kode ordernya.`);
  if (order.status !== "done") stop(`STOP: status order ${a.orderCode} masih "${order.status}", belum "done". Selesaikan order dulu, baru kirim email.`);
  const to = cleanEmail(order.email);
  if (!to) stop(`STOP: order ${a.orderCode} tidak punya alamat email yang valid.`);

  console.log(`Order ${order.order_code}: ${order.game_name || order.game_slug || "?"} — ${order.product_name || "?"} → ${maskEmail(to)}`);
  if (a.kode !== null) {
    // Catatan QC: jangan menimpa kode yang sudah ada tanpa sengaja (salah ketik kode order
    // = kode pembeli lain tertimpa dan ia dikirimi kode yang salah).
    const lama = String(order.custom_data?.result_code ?? "").trim();
    if (lama && lama !== String(a.kode) && !a.ganti) {
      stop(`STOP: order ini sudah punya kode tersimpan (${lama}). Kalau memang mau diganti, jalankan lagi dengan tambahan --ganti.`);
    }
    order.custom_data = mergeResultCode(order.custom_data, a.kode, order.game_slug);
    if (!a.dry) {
      const { error: e1 } = await supabase.from("orders").update({ custom_data: order.custom_data }).eq("id", order.id);
      if (e1) stop(`GAGAL menyimpan kode ke order: ${e1.message}`);
      console.log("Kode tersimpan di order (tampil di halaman order pembeli).");
    }
  }

  const supportWa = String(process.env.MAIL_SUPPORT_WA || "").trim() || DEFAULT_SUPPORT_WA;
  const mail = buildEmail(order, "done", null, { supportWa });

  if (a.dry) {
    console.log("[DRY] Tidak ada yang disimpan atau dikirim.");
    console.log(`Kepada : ${maskEmail(to)}`);
    console.log(`Subjek : ${mail.subject}`);
    console.log("─".repeat(40));
    console.log(mail.text);
    return;
  }

  let res;
  try {
    res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: String(process.env.MAIL_FROM || "").trim() || DEFAULT_FROM,
        to: [to],
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        reply_to: String(process.env.MAIL_REPLY_TO || "").trim() || DEFAULT_REPLY_TO,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (e) {
    stop(`GAGAL kirim: 0 ${String(e?.name || "Error")} (jaringan / timeout ${SEND_TIMEOUT_MS / 1000} detik)`);
  }
  if (!res.ok) {
    let name = "";
    let message = "";
    try {
      const body = await res.json();
      name = String(body?.name || "");
      message = String(body?.message || "");
    } catch {
      /* badan respons bukan JSON */
    }
    stop(`GAGAL kirim: ${res.status} ${name} ${message}`.trim());
  }

  const { error: e2 } = await supabase.from("orders").update({ email_done_sent_at: new Date().toISOString() }).eq("id", order.id);
  console.log(`TERKIRIM ke ${maskEmail(to)} - ${mail.subject}`);
  if (e2) console.error(`Catatan: email sudah terkirim, tetapi tanda email_done_sent_at gagal disimpan: ${e2.message}`);
}

// Hanya jalan bila file ini dieksekusi langsung (bukan saat di-import oleh test).
if (String(process.argv[1] || "").replace(/\\/g, "/").endsWith("scripts/kirim-email.mjs")) {
  main().catch((e) => stop(`GAGAL: ${e?.message || e}`));
}
