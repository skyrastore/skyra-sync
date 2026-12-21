// ═══════════════════════════════════════════════════════════
// Email pembeli (Resend) — "outbox" berkala.
//
// Satu sapuan tiap MAIL_SWEEP_INTERVAL_MS (default 30 dtk) mencari order yang
// perlu email (paid / done / failed-refunded) langsung dari tabel orders.
// Sengaja TIDAK dikaitkan ke tiap jalur kode: status order berubah dari banyak
// tempat (route web, panel admin, worker Heart/Joki, VPS), jadi sumber
// kebenarannya adalah isi tabel.
//
// Aman dari kirim ganda: kolom orders.email_*_sent_at DIKLAIM dulu
// (update … is null) baru Resend dipanggil. Gagal sementara → klaim dilepas
// supaya dicoba lagi (maks. 24 jam sejak kejadian), dengan jeda per order
// (5 menit, berlipat sampai 1 jam) dan sapuan LANJUT ke order berikutnya.
// Kuota/rate limit Resend (429) → semua pengiriman jeda 1 jam + satu peringatan.
//
// "failed" tanpa refund DITAHAN MAIL_FAIL_GRACE_MS (default 15 menit) sejak
// pertama terlihat (catatan di memori; restart = masa tunggu mulai lagi):
// status failed sering hanya sementara (refund Heart/Joki, retry admin).
//
// Env (VPS): RESEND_API_KEY (kosong = fitur MATI), MAIL_FROM, MAIL_REPLY_TO,
// MAIL_START_AT, MAIL_DAILY_CAP, MAIL_SWEEP_INTERVAL_MS, MAIL_FAIL_GRACE_MS,
// MAIL_SUPPORT_WA. Kunci API tidak pernah ditulis ke log.
//
// Keranjang (cart, 19/12/2026): SATU email "payment received" per keranjang yang mendaftar
// semua item. Baris keranjang MANA PUN yang jatuh tempo "paid" boleh memicunya (jadi email
// tidak hilang bila baris pertama sudah done lebih dulu); kunci kirim-sekali = kolom
// email_paid_sent_at di baris PERTAMA (cart_id = id), diklaim atomik tanpa syarat status.
// Baris lain baru ditandai SETELAH email keranjang benar-benar terkirim (atau ditolak
// permanen). Email "completed" / "failed-refunded" tetap per item.
// Butuh migrasi 2026121620_buyer_emails.sql; sebelum migrasi dijalankan
// TIDAK ADA email yang dikirim.
// ═══════════════════════════════════════════════════════════

import { decideEvent, buildEmail, eventTimeMs, EVENT_COLUMN, MAX_EVENT_AGE_MS, FAIL_MAX_AGE_MS, DEFAULT_SUPPORT_WA } from "./buyer-email.js";
import { isProductionEnv } from "./env-mode.js";
import { cartColumnsReady, loadCartRows } from "./cart.js";

const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;
const BATCH_LIMIT = 20;
const CONFIG_PAUSE_MS = 10 * 60 * 1000;
const QUOTA_PAUSE_MS = 60 * 60 * 1000;
const DEFAULT_DAILY_CAP = 90;
export const FAIL_GRACE_MS = 15 * 60 * 1000;
// Klaim email keranjang yang lebih tua dari ini dianggap sudah selesai (terkirim / dilepas).
const CART_CLAIM_SETTLE_MS = 2 * 60 * 1000;
const FAIL_SEEN_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const START_AT_STALE_MS = 60 * 60 * 1000;
// Jeda coba ulang per order setelah gagal sementara.
const RETRY_BACKOFF_MIN_MS = 5 * 60 * 1000;
const RETRY_BACKOFF_MAX_MS = 60 * 60 * 1000;
// Gagal sementara berturut-turut segini dalam satu sapuan = Resend/jaringan
// sedang bermasalah → sisanya ditunda ke sapuan berikutnya.
const MAX_CONSECUTIVE_RETRY = 3;

const ORDER_COLS =
  "id, order_code, status, email, order_source, game_slug, game_name, product_name, qty, total_idr, " +
  "paid_at, fulfilled_at, refunded_at, custom_data, email_paid_sent_at, email_done_sent_at, email_fail_sent_at";

// Status yang masih sah saat klaim (order bisa berubah di antara baca & klaim).
const CLAIM_STATUSES = {
  paid: ["paid", "fulfilling"],
  done: ["done"],
  fail: ["failed", "refunded"],
};

export function mailConfig(env = process.env, bootMs = Date.now()) {
  const apiKey = String(env.RESEND_API_KEY || "").trim();
  const rawStart = String(env.MAIL_START_AT || "").trim();
  const parsed = rawStart ? Date.parse(rawStart) : NaN;
  // MAIL_DAILY_CAP kosong = tidak diisi (Number("") itu 0!). 0 / negatif / bukan
  // angka = tidak valid → default, dengan satu peringatan saat proses menyala.
  const rawCap = String(env.MAIL_DAILY_CAP ?? "").trim();
  const cap = rawCap ? Math.floor(Number(rawCap)) : NaN;
  const capOk = Number.isFinite(cap) && cap >= 1;
  const sweep = Number(env.MAIL_SWEEP_INTERVAL_MS);
  const rawGrace = String(env.MAIL_FAIL_GRACE_MS ?? "").trim();
  const grace = rawGrace ? Number(rawGrace) : NaN;
  return {
    apiKey,
    from: String(env.MAIL_FROM || "").trim() || "Skyra Store <no-reply@skyra.id>",
    replyTo: String(env.MAIL_REPLY_TO || "").trim() || "support@skyra.id",
    // MAIL_START_AT kosong / tidak valid → waktu proses menyala (paling aman:
    // tidak ada order lama yang ikut terkirim).
    startAtMs: Number.isFinite(parsed) ? parsed : bootMs,
    startAtInvalid: !!rawStart && !Number.isFinite(parsed),
    // Jauh sebelum proses menyala → order lama sejak waktu itu BISA ikut dikirimi email
    // (saat menyala dihitung dulu; peringatan hanya kalau memang ada).
    startAtStale: Number.isFinite(parsed) && parsed < bootMs - START_AT_STALE_MS,
    dailyCap: capOk ? cap : DEFAULT_DAILY_CAP,
    dailyCapInvalid: !!rawCap && !capOk,
    failGraceMs: Number.isFinite(grace) && grace >= 0 ? grace : FAIL_GRACE_MS,
    supportWa: String(env.MAIL_SUPPORT_WA || "").trim() || DEFAULT_SUPPORT_WA,
    sweepMs: Number.isFinite(sweep) && sweep >= 5000 ? sweep : 30_000,
    // Sama dengan sheet-sync.js: order saat SEMUA gateway masih sandbox
    // bukan order sungguhan → tidak dikirimi email.
    production: isProductionEnv(env),
  };
}

// Kirim satu email lewat Resend. Tidak pernah melempar error.
// kind: "ok" | "retry" (jaringan/5xx/408/409 idempotensi bersamaan) | "quota" (429 atau
// badan error menyebut kuota/rate limit) | "config" (401/403) | "reject" (4xx lain).
export async function sendViaResend({ apiKey, from, replyTo, to, subject, html, text, idempotencyKey }, fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(RESEND_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ from, to: [to], subject, html, text, reply_to: replyTo }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (e) {
    return { kind: "retry", status: 0, detail: String(e?.name || "Error") };
  }
  const status = Number(res?.status) || 0;
  if (status >= 200 && status < 300) return { kind: "ok", status };
  let detail = "";
  let name = "";
  let message = "";
  try {
    const body = await res.json();
    name = String(body?.name || "");
    message = String(body?.message || "");
    detail = (name || message).slice(0, 160);
  } catch {
    /* badan respons bukan JSON */
  }
  if (status === 401 || status === 403) return { kind: "config", status, detail };
  if (status === 429 || /quota|rate[\s_-]?limit/i.test(`${name} ${message}`)) return { kind: "quota", status, detail };
  // 409 concurrent_idempotent_requests: permintaan dengan kunci yang sama masih
  // diproses Resend → coba lagi nanti. 409 lain (kunci dipakai isi berbeda) = tolak.
  if (status === 408 || status >= 500 || (status === 409 && name === "concurrent_idempotent_requests")) return { kind: "retry", status, detail };
  return { kind: "reject", status, detail };
}

const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const isMissingSchema = (error) =>
  ["42703", "42P01", "PGRST204", "PGRST205"].includes(String(error?.code || "")) || /email_(paid|done|fail)_sent_at/.test(String(error?.message || ""));

/**
 * deps: { db, fetchImpl, notifyAdmin, cfg, now, sleepMs, log }
 * Return { sweep, state } — sweep() aman dipanggil bertumpuk (yang kedua dilewati).
 */
export function createEmailOutbox({ db, fetchImpl = fetch, notifyAdmin = async () => {}, cfg, now = () => Date.now(), sleepMs = 600, log = console }) {
  const state = {
    running: false, schemaWarned: false, day: null, sentToday: 0, capAlertedDay: null, quotaAlertedDay: null, pausedUntil: 0, configAlerted: false,
    failSeen: new Map(), // order.id → ms pertama kali terlihat failed tanpa refund
    backoff: new Map(), // `${order.id}:${event}` → { nextAt, delayMs }
  };
  const failGraceMs = Number.isFinite(cfg.failGraceMs) && cfg.failGraceMs >= 0 ? cfg.failGraceMs : FAIL_GRACE_MS;

  const CART_COLS = ", cart_id, cart_index, cart_size, cart_code, cart_total_idr";
  let cols = ORDER_COLS;
  const base = () =>
    db
      .from("orders")
      .select(cols)
      .not("email", "is", null)
      .neq("email", "")
      .or("order_source.is.null,order_source.neq.manual")
      .is("custom_data->>legacy_record_id", null);

  async function selectCandidates(t) {
    // Kolom cart hanya diminta bila migrasi 2026121910 sudah di-apply.
    // Cek kolom gagal (DB tidak terbaca) → sapuan ini dilewati seperti gagal baca biasa.
    try {
      cols = (await cartColumnsReady(db)) ? ORDER_COLS + CART_COLS : ORDER_COLS;
    } catch (e) {
      return { error: { code: "CART_SCHEMA_UNKNOWN", message: e?.message || "cek kolom cart gagal" } };
    }
    const startIso = new Date(cfg.startAtMs).toISOString();
    // paid/done/refund: kejadian setelah MAIL_START_AT DAN belum lewat 24 jam.
    const freshIso = new Date(Math.max(cfg.startAtMs, t - MAX_EVENT_AGE_MS)).toISOString();
    // failed tanpa refund: dibayar setelah MAIL_START_AT DAN belum lewat 7 hari.
    const failIso = new Date(Math.max(cfg.startAtMs, t - FAIL_MAX_AGE_MS)).toISOString();
    // Batas tiap query SAMA dengan batas di decideEvent, supaya baris yang tidak
    // akan pernah dikirimi email tidak ikut terpilih dan menghalangi baris baru
    // (limit 20). Terbaru dulu: baris yang terus gagal tidak menahan yang baru.
    const results = await Promise.all([
      base().in("status", CLAIM_STATUSES.paid).is("email_paid_sent_at", null).is("email_done_sent_at", null).is("email_fail_sent_at", null)
        .gte("paid_at", freshIso).order("paid_at", { ascending: false }).limit(BATCH_LIMIT),
      base().eq("status", "done").is("email_done_sent_at", null).gte("fulfilled_at", freshIso).order("fulfilled_at", { ascending: false }).limit(BATCH_LIMIT),
      base().eq("status", "failed").is("refunded_at", null).is("email_fail_sent_at", null).gte("paid_at", failIso).order("paid_at", { ascending: false }).limit(BATCH_LIMIT),
      base().in("status", CLAIM_STATUSES.fail).is("email_fail_sent_at", null).gte("refunded_at", freshIso).order("refunded_at", { ascending: false }).limit(BATCH_LIMIT),
    ]);
    const error = results.find((r) => r?.error)?.error || null;
    if (error) return { error };
    // Daftar failed-tanpa-refund lengkap (tidak terpotong limit)? Hanya saat
    // lengkap, order yang TIDAK muncul boleh dianggap sudah keluar dari status itu.
    const failedComplete = (results[2].data || []).length < BATCH_LIMIT;
    const seen = new Set();
    const rows = [];
    for (const r of results) for (const o of r.data || []) if (!seen.has(o.id)) { seen.add(o.id); rows.push(o); }
    // truncated: ada query yang kena limit → jumlah sebenarnya bisa lebih banyak.
    return { rows, failedComplete, truncated: results.some((r) => (r.data || []).length >= BATCH_LIMIT) };
  }

  // Hanya BACA (dipakai saat proses menyala): berapa order yang akan dikirimi email menurut
  // aturan yang sama dengan sapuan (query + decideEvent). Tidak mengklaim, tidak mengirim,
  // tidak mengubah state. Gagal baca → null. Dibatasi limit query (maks. 4 × 20 baris).
  async function countPending(t = now()) {
    try {
      const sel = await selectCandidates(t);
      if (sel.error) return null;
      let count = 0;
      for (const order of sel.rows) {
        const d = decideEvent(order, { now: t, startAt: cfg.startAtMs });
        if (d.event && !d.invalidEmail) count++;
      }
      return { count, truncated: !!sel.truncated };
    } catch {
      return null;
    }
  }

  // Jumlah email yang sudah diklaim hari ini (UTC) — dibaca dari DB saat proses
  // baru menyala / ganti hari, supaya restart pm2 tidak mengulang jatah harian.
  async function loadDayCount(t) {
    const day = utcDay(t);
    if (state.day === day) return true;
    const dayIso = `${day}T00:00:00.000Z`;
    let total = 0;
    for (const col of Object.values(EVENT_COLUMN)) {
      let q = db.from("orders").select("id", { count: "exact", head: true }).gte(col, dayIso);
      // Keranjang: hanya baris pertama yang benar-benar dikirimi email "paid".
      if (col === EVENT_COLUMN.paid && cols !== ORDER_COLS) q = q.or("cart_id.is.null,cart_index.eq.1");
      const { count, error } = await q;
      if (error) return { error };
      total += Number(count || 0);
    }
    state.day = day;
    state.sentToday = total;
    return true;
  }

  // Sudah diperingatkan hari ini (UTC) oleh proses sebelum restart? → cukup sekali.
  async function alertedToday(kind, day) {
    try {
      const { data } = await db.from("admin_alerts").select("id").eq("kind", kind).gte("created_at", `${day}T00:00:00.000Z`).limit(1);
      return !!data?.length;
    } catch {
      return false; // lanjut kirim peringatan
    }
  }

  async function alertQuotaOnce(t, r) {
    const day = utcDay(t);
    if (state.quotaAlertedDay === day) return;
    state.quotaAlertedDay = day;
    if (await alertedToday("email_quota", day)) return;
    await notifyAdmin(
      `✉️ <b>Kuota email Resend habis / dibatasi</b>\n\n` +
        `Resend menolak pengiriman karena kuota atau rate limit (HTTP ${r.status}). ` +
        `Semua email pembeli dijeda 1 jam lalu dicoba lagi otomatis. Cek pemakaian kuota di dashboard Resend.`,
      {},
      { kind: "email_quota", level: "important", title: "Kuota email Resend habis" },
    ).catch((e) => log.warn("[email] peringatan kuota gagal:", e?.message || e));
  }

  async function alertCapOnce(t, pending) {
    const day = utcDay(t);
    if (state.capAlertedDay === day) return;
    state.capAlertedDay = day;
    if (await alertedToday("email_cap", day)) return;
    log.warn(`[email] batas harian ${cfg.dailyCap} tercapai — berhenti sampai besok (UTC)`);
    await notifyAdmin(
      `✉️ <b>Batas email harian tercapai</b>\n\n` +
        `Sudah ${state.sentToday} email pembeli terkirim hari ini (batas ${cfg.dailyCap}/hari). ` +
        `${pending} email berikutnya ditahan dan pengiriman berhenti sampai besok (07:00 WIB). ` +
        `Email yang kejadiannya masih di bawah 24 jam akan disusulkan besok.`,
      {},
      { kind: "email_cap", level: "important", title: "Batas email harian tercapai" },
    ).catch((e) => log.warn("[email] peringatan batas harian gagal:", e?.message || e));
  }

  // plainFailed: email "not completed" hanya sah selama order MASIH failed tanpa refund.
  // anyStatus (klaim email keranjang di baris pertama): tanpa syarat status — baris pertama
  // boleh saja sudah done; yang dijaga hanya "belum pernah diklaim".
  async function claim(order, col, statuses, iso, plainFailed = false, anyStatus = false) {
    let q = db.from("orders").update({ [col]: iso }).eq("id", order.id).is(col, null);
    if (!anyStatus) q = q.in("status", plainFailed ? ["failed"] : statuses);
    if (plainFailed) q = q.is("refunded_at", null);
    const { data, error } = await q.select("id");
    if (error) return { error };
    return { won: Array.isArray(data) && data.length > 0 };
  }

  // Email keranjang sudah terkirim (atau ditolak permanen) → tandai semua baris lain supaya
  // tidak dibaca ulang. Gagal menandai tidak membuat email ganda: kuncinya ada di baris pertama.
  async function markCartPaidSent(cartId, iso) {
    const { error } = await db.from("orders").update({ email_paid_sent_at: iso }).eq("cart_id", cartId).is("email_paid_sent_at", null);
    if (error) log.error(`[email] tandai baris keranjang ${cartId} gagal:`, error.message);
  }

  async function release(order, col, iso) {
    const { error } = await db.from("orders").update({ [col]: null }).eq("id", order.id).eq(col, iso);
    if (error) log.error(`[email] lepas klaim ${order.order_code} gagal (email tidak akan dicoba lagi):`, error.message);
  }

  async function sweepInner() {
    const t = now();
    if (t < state.pausedUntil) return { skipped: "paused" };

    const sel = await selectCandidates(t);
    if (sel.error) {
      if (isMissingSchema(sel.error)) {
        if (!state.schemaWarned) {
          state.schemaWarned = true;
          log.warn("[email] kolom orders.email_*_sent_at belum ada — jalankan migrasi 2026121620_buyer_emails.sql. Email TIDAK dikirim sampai migrasi dijalankan.");
        }
        return { skipped: "schema" };
      }
      log.error("[email] baca order gagal:", sel.error.message);
      return { skipped: "error" };
    }
    state.schemaWarned = false;

    const due = [];
    const failedNow = new Set();
    for (const order of sel.rows) {
      const d = decideEvent(order, { now: t, startAt: cfg.startAtMs });
      if (!d.event) continue;
      // "failed" tanpa refund: tahan dulu selama masa tunggu — sering hanya
      // sementara. Di-refund dalam masa tunggu → varian "refunded" (langsung).
      if (d.event === "fail" && d.variant === "failed") {
        failedNow.add(order.id);
        if (!state.failSeen.has(order.id)) state.failSeen.set(order.id, t);
        if (t - state.failSeen.get(order.id) < failGraceMs) continue;
      }
      const b = state.backoff.get(`${order.id}:${d.event}`);
      if (b && t < b.nextAt) continue; // baru saja gagal sementara → tunggu jedanya
      due.push({ order, d });
    }
    // Order yang sudah keluar dari failed-tanpa-refund (atau catatannya > 48 jam) dilupakan.
    for (const [id, first] of state.failSeen) {
      if (t - first > FAIL_SEEN_MAX_AGE_MS || (sel.failedComplete && !failedNow.has(id))) state.failSeen.delete(id);
    }
    for (const [key, b] of state.backoff) if (t - b.nextAt > FAIL_SEEN_MAX_AGE_MS) state.backoff.delete(key);
    if (!due.length) return { sent: 0 };

    const counted = await loadDayCount(t);
    if (counted !== true) {
      log.error("[email] hitung email hari ini gagal:", counted.error?.message);
      return { skipped: "error" };
    }

    let sent = 0;
    let handled = 0;
    let retried = 0;
    let retryStreak = 0;
    for (let i = 0; i < due.length; i++) {
      const { order, d } = due[i];
      const col = EVENT_COLUMN[d.event];
      const plainFailed = d.event === "fail" && d.variant === "failed";
      const backoffKey = `${order.id}:${d.event}`;
      const iso = new Date(now()).toISOString();

      // Alamat tidak valid: tandai selesai (tanpa kirim) supaya tidak dibaca ulang terus.
      if (d.invalidEmail) {
        const c = await claim(order, col, CLAIM_STATUSES[d.event], iso, plainFailed);
        if (c.error) { log.error("[email] klaim gagal:", c.error.message); return { sent, skipped: "error" }; }
        if (c.won) log.warn(`[email] ${order.order_code}: alamat email tidak valid — ${d.event} dilewati`);
        handled++;
        continue;
      }

      if (state.sentToday >= cfg.dailyCap) {
        await alertCapOnce(t, due.length - handled);
        return { sent, skipped: "cap" };
      }

      // Keranjang, email "paid": SATU email untuk seluruh keranjang. target = baris yang
      // diklaim/dilepas (baris pertama keranjang); order tunggal: order itu sendiri.
      let cartItems = null;
      let target = order;
      let backoffKeyOf = backoffKey;
      const isCartPaid = d.event === "paid" && !!order.cart_id;
      if (isCartPaid) {
        const rows = await loadCartRows(db, order.cart_id, "id, order_code, game_name, product_name, qty, total_idr, cart_index, status, email_paid_sent_at");
        const anchor = rows && rows.find((r) => r.id === order.cart_id);
        if (!rows || !anchor || rows.length !== Number(order.cart_size)) {
          // Gagal baca item keranjang → coba lagi di sapuan berikutnya (belum ada yang diklaim).
          log.warn(`[email] ${order.order_code}: item keranjang belum terbaca — ditunda`);
          handled++;
          continue;
        }
        if (anchor.email_paid_sent_at) {
          // Email keranjang sedang/sudah dikirim proses lain. Baris ini hanya ditandai bila
          // klaim itu sudah lama (≥ 2 menit: pengirimnya pasti sudah selesai atau melepas).
          if (order.id !== anchor.id && now() - Date.parse(anchor.email_paid_sent_at) >= CART_CLAIM_SETTLE_MS) {
            const c = await claim(order, col, CLAIM_STATUSES[d.event], iso, plainFailed);
            if (c.error) { log.error("[email] klaim gagal:", c.error.message); return { sent, skipped: "error" }; }
          }
          handled++;
          continue;
        }
        backoffKeyOf = `cart:${order.cart_id}:paid`;
        const cb = state.backoff.get(backoffKeyOf);
        if (cb && now() < cb.nextAt) { handled++; continue; }
        cartItems = rows;
        target = { ...order, id: anchor.id, order_code: order.cart_code || anchor.order_code };
      }

      // Bangun isi DULU: kalau template melempar error, belum ada yang diklaim.
      let mail;
      try {
        mail = buildEmail(order, d.event, d.variant, { supportWa: cfg.supportWa, cartItems });
      } catch (e) {
        log.error(`[email] ${order.order_code}: gagal menyusun email ${d.event}:`, e?.message || e);
        handled++;
        continue;
      }

      const c = await claim(target, col, CLAIM_STATUSES[d.event], iso, plainFailed, isCartPaid);
      if (c.error) { log.error("[email] klaim gagal:", c.error.message); return { sent, skipped: "error" }; }
      handled++;
      if (!c.won) continue; // proses/sapuan lain sudah mengambilnya, atau status berubah

      const r = await sendViaResend(
        { apiKey: cfg.apiKey, from: cfg.from, replyTo: cfg.replyTo, to: d.to, ...mail, idempotencyKey: `${target.order_code}-${d.event}${d.variant ? `-${d.variant}` : ""}` },
        fetchImpl,
      );

      if (r.kind === "ok") {
        sent++;
        retryStreak = 0;
        state.sentToday++;
        state.configAlerted = false; // Resend sehat lagi → 401/403 berikutnya diperingatkan lagi
        state.backoff.delete(backoffKeyOf);
        state.failSeen.delete(order.id);
        log.log(`[email] ${target.order_code}: ${d.event}${d.variant ? `/${d.variant}` : ""} terkirim`);
        // Baru SEKARANG baris keranjang lain ditandai (email keranjangnya sudah terkirim).
        if (isCartPaid) await markCartPaidSent(order.cart_id, iso);
      } else if (r.kind === "reject") {
        // 4xx (alamat ditolak, dsb.) — klaim dipertahankan, tidak dicoba lagi.
        state.backoff.delete(backoffKeyOf);
        state.failSeen.delete(order.id);
        if (isCartPaid) await markCartPaidSent(order.cart_id, iso);
        log.error(`[email] ${order.order_code}: ${d.event} DITOLAK Resend (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — tidak dicoba lagi`);
      } else {
        // Sementara (jaringan/5xx), kuota (429) atau konfigurasi (401/403): lepas
        // klaim supaya dicoba lagi, kecuali kejadiannya sudah terlalu lama
        // (24 jam; "failed" tanpa refund: 7 hari sejak dibayar).
        const at = eventTimeMs(order, d.event);
        const tooOld = Number.isFinite(at) && now() - at > (plainFailed ? FAIL_MAX_AGE_MS : MAX_EVENT_AGE_MS);
        if (tooOld) {
          log.error(`[email] ${order.order_code}: ${d.event} gagal (HTTP ${r.status}) dan kejadiannya sudah terlalu lama — berhenti mencoba`);
          if (isCartPaid) await markCartPaidSent(order.cart_id, iso);
        } else await release(target, col, iso);
        if (r.kind === "config") {
          state.pausedUntil = now() + CONFIG_PAUSE_MS;
          log.error(`[email] Resend menolak kredensial/domain (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — jeda 10 menit`);
          if (!state.configAlerted) {
            state.configAlerted = true;
            await notifyAdmin(
              `✉️ <b>Email pembeli gagal terkirim</b>\n\n` +
                `Resend menolak permintaan (HTTP ${r.status}). Cek RESEND_API_KEY di VPS dan status verifikasi domain skyra.id di Resend. ` +
                `Pengiriman dicoba lagi tiap 10 menit.`,
              {},
              { kind: "email_config", level: "important", title: "Email pembeli gagal terkirim" },
            ).catch((e) => log.warn("[email] peringatan konfigurasi gagal:", e?.message || e));
          }
          return { sent, skipped: "config" };
        }
        if (r.kind === "quota") {
          state.pausedUntil = now() + QUOTA_PAUSE_MS;
          log.error(`[email] kuota / rate limit Resend (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — semua pengiriman jeda 1 jam`);
          await alertQuotaOnce(t, r);
          return { sent, skipped: "quota" };
        }
        // Gagal sementara untuk SATU order: beri jeda order ini (5 menit, berlipat
        // sampai 1 jam) dan lanjut ke order berikutnya — satu email bermasalah
        // tidak boleh menahan antrean.
        const prev = state.backoff.get(backoffKeyOf);
        const delayMs = prev ? Math.min(prev.delayMs * 2, RETRY_BACKOFF_MAX_MS) : RETRY_BACKOFF_MIN_MS;
        state.backoff.set(backoffKeyOf, { nextAt: now() + delayMs, delayMs });
        retried++;
        log.warn(
          `[email] ${order.order_code}: ${d.event} gagal sementara (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — dicoba lagi ±${Math.round(delayMs / 60_000)} menit lagi`,
        );
        // Beruntun gagal = masalahnya di Resend/jaringan, bukan di satu email.
        if (++retryStreak >= MAX_CONSECUTIVE_RETRY) return { sent, skipped: "retry" };
      }

      if (sleepMs > 0 && i < due.length - 1) await new Promise((res) => setTimeout(res, sleepMs));
    }
    return retried ? { sent, skipped: "retry" } : { sent };
  }

  async function sweep() {
    if (state.running) return { skipped: "busy" };
    state.running = true;
    try {
      return await sweepInner();
    } catch (e) {
      log.error("[email] sapuan error:", e?.message || e);
      return { skipped: "error" };
    } finally {
      state.running = false;
    }
  }

  return { sweep, state, countPending };
}

// Dipanggil sekali dari index.js. Tanpa RESEND_API_KEY: tidak ada query,
// tidak ada timer — hanya satu baris log.
export async function startEmailOutbox(env = process.env, deps = {}) {
  const cfg = mailConfig(env);
  const log = deps.log || console;
  if (!cfg.apiKey) {
    log.log("✉️ Email pembeli: MATI (RESEND_API_KEY kosong)");
    return null;
  }
  if (!cfg.production) {
    log.log("✉️ Email pembeli: MATI (mode uji coba — SKYRA_ENV bukan production)");
    return null;
  }
  if (cfg.startAtInvalid) log.warn("✉️ Email pembeli: MAIL_START_AT tidak valid — memakai waktu proses menyala");
  if (cfg.dailyCapInvalid) log.warn(`✉️ Email pembeli: MAIL_DAILY_CAP tidak valid (harus angka ≥ 1) — memakai default ${cfg.dailyCap}/hari`);
  const db = deps.db || (await import("./supabase.js")).supabase;
  const notifyAdmin = deps.notifyAdmin || (await import("./telegram.js")).notifyAdmin;
  const outbox = createEmailOutbox({ db, notifyAdmin, cfg, fetchImpl: deps.fetchImpl, log });
  log.log(
    `✉️ Email pembeli: AKTIF — sapuan tiap ${Math.round(cfg.sweepMs / 1000)} dtk, batas ${cfg.dailyCap}/hari, ` +
      `hanya kejadian sejak ${new Date(cfg.startAtMs).toISOString()}`,
  );
  // MAIL_START_AT adalah waktu go-live yang tetap → "jauh sebelum proses menyala" itu normal
  // setelah hari pertama. Peringatan hanya dicetak kalau MEMANG ada order yang akan dikirimi
  // email (hitungan baca-saja, tanpa kode order / alamat email). Tidak ditunggu: proses
  // menyala tidak tertahan; query gagal → diam saja, sapuan berjalan seperti biasa.
  const pendingCheck = cfg.startAtStale
    ? outbox
        .countPending()
        .then((p) => {
          if (p && p.count > 0) {
            log.warn(
              `✉️ Email pembeli: PERINGATAN — ${p.count}${p.truncated ? "+" : ""} order sejak MAIL_START_AT (${new Date(cfg.startAtMs).toISOString()}) belum dikirimi email dan akan dikirimi. ` +
                `Kalau tidak disengaja, ubah MAIL_START_AT lalu restart.`,
            );
          }
          return p;
        })
        .catch(() => null)
    : Promise.resolve(null);
  const timer = (deps.setInterval || setInterval)(() => {
    outbox.sweep().catch((e) => log.error("[email] sapuan error:", e?.message || e));
  }, cfg.sweepMs);
  return { outbox, timer, pendingCheck };
}
