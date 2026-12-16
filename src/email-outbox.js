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
// supaya sapuan berikutnya mencoba lagi (maks. 24 jam sejak kejadian).
//
// Env (VPS): RESEND_API_KEY (kosong = fitur MATI), MAIL_FROM, MAIL_REPLY_TO,
// MAIL_START_AT, MAIL_DAILY_CAP, MAIL_SWEEP_INTERVAL_MS. Kunci API tidak
// pernah ditulis ke log.
// Butuh migrasi 2026121620_buyer_emails.sql; sebelum migrasi dijalankan
// TIDAK ADA email yang dikirim.
// ═══════════════════════════════════════════════════════════

import { decideEvent, buildEmail, eventTimeMs, EVENT_COLUMN, MAX_EVENT_AGE_MS } from "./buyer-email.js";

const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;
const BATCH_LIMIT = 20;
const CONFIG_PAUSE_MS = 10 * 60 * 1000;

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
  const cap = Number(env.MAIL_DAILY_CAP);
  const sweep = Number(env.MAIL_SWEEP_INTERVAL_MS);
  return {
    apiKey,
    from: String(env.MAIL_FROM || "").trim() || "Skyra Store <no-reply@skyra.id>",
    replyTo: String(env.MAIL_REPLY_TO || "").trim() || "support@skyra.id",
    // MAIL_START_AT kosong / tidak valid → waktu proses menyala (paling aman:
    // tidak ada order lama yang ikut terkirim).
    startAtMs: Number.isFinite(parsed) ? parsed : bootMs,
    startAtInvalid: !!rawStart && !Number.isFinite(parsed),
    dailyCap: Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : 90,
    sweepMs: Number.isFinite(sweep) && sweep >= 5000 ? sweep : 30_000,
    // Sama dengan sheet-sync.js: order saat SEMUA gateway masih sandbox
    // bukan order sungguhan → tidak dikirimi email.
    production:
      String(env.DOKU_ENV || "sandbox").toLowerCase() === "production" || String(env.IPAYMU_ENV || "sandbox").toLowerCase() === "production",
  };
}

// Kirim satu email lewat Resend. Tidak pernah melempar error.
// kind: "ok" | "retry" (jaringan/5xx/429) | "config" (401/403) | "reject" (4xx lain).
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
  try {
    const body = await res.json();
    detail = String(body?.name || body?.message || "").slice(0, 160);
  } catch {
    /* badan respons bukan JSON */
  }
  if (status === 401 || status === 403) return { kind: "config", status, detail };
  if (status === 408 || status === 429 || status >= 500) return { kind: "retry", status, detail };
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
  const state = { running: false, schemaWarned: false, day: null, sentToday: 0, capAlertedDay: null, pausedUntil: 0, configAlerted: false };

  const base = () =>
    db
      .from("orders")
      .select(ORDER_COLS)
      .not("email", "is", null)
      .neq("order_source", "manual")
      .is("custom_data->>legacy_record_id", null);

  async function selectCandidates(t) {
    const startIso = new Date(cfg.startAtMs).toISOString();
    // paid/done/refund: kejadian setelah MAIL_START_AT DAN belum lewat 24 jam.
    const freshIso = new Date(Math.max(cfg.startAtMs, t - MAX_EVENT_AGE_MS)).toISOString();
    const results = await Promise.all([
      base().in("status", CLAIM_STATUSES.paid).is("email_paid_sent_at", null).is("email_done_sent_at", null).is("email_fail_sent_at", null)
        .gte("paid_at", freshIso).order("paid_at", { ascending: true }).limit(BATCH_LIMIT),
      base().eq("status", "done").is("email_done_sent_at", null).gte("fulfilled_at", freshIso).order("fulfilled_at", { ascending: true }).limit(BATCH_LIMIT),
      base().eq("status", "failed").is("email_fail_sent_at", null).gte("paid_at", startIso).order("paid_at", { ascending: true }).limit(BATCH_LIMIT),
      base().in("status", CLAIM_STATUSES.fail).is("email_fail_sent_at", null).gte("refunded_at", freshIso).order("refunded_at", { ascending: true }).limit(BATCH_LIMIT),
    ]);
    const error = results.find((r) => r?.error)?.error || null;
    if (error) return { error };
    const seen = new Set();
    const rows = [];
    for (const r of results) for (const o of r.data || []) if (!seen.has(o.id)) { seen.add(o.id); rows.push(o); }
    return { rows };
  }

  // Jumlah email yang sudah diklaim hari ini (UTC) — dibaca dari DB saat proses
  // baru menyala / ganti hari, supaya restart pm2 tidak mengulang jatah harian.
  async function loadDayCount(t) {
    const day = utcDay(t);
    if (state.day === day) return true;
    const dayIso = `${day}T00:00:00.000Z`;
    let total = 0;
    for (const col of Object.values(EVENT_COLUMN)) {
      const { count, error } = await db.from("orders").select("id", { count: "exact", head: true }).gte(col, dayIso);
      if (error) return { error };
      total += Number(count || 0);
    }
    state.day = day;
    state.sentToday = total;
    return true;
  }

  async function alertCapOnce(t, pending) {
    const day = utcDay(t);
    if (state.capAlertedDay === day) return;
    state.capAlertedDay = day;
    try {
      // Sudah diperingatkan hari ini oleh proses sebelum restart? → cukup sekali.
      const { data } = await db.from("admin_alerts").select("id").eq("kind", "email_cap").gte("created_at", `${day}T00:00:00.000Z`).limit(1);
      if (data?.length) return;
    } catch {
      /* lanjut kirim peringatan */
    }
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

  async function claim(order, col, statuses, iso) {
    const { data, error } = await db.from("orders").update({ [col]: iso }).eq("id", order.id).is(col, null).in("status", statuses).select("id");
    if (error) return { error };
    return { won: Array.isArray(data) && data.length > 0 };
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
    for (const order of sel.rows) {
      const d = decideEvent(order, { now: t, startAt: cfg.startAtMs });
      if (d.event) due.push({ order, d });
    }
    if (!due.length) return { sent: 0 };

    const counted = await loadDayCount(t);
    if (counted !== true) {
      log.error("[email] hitung email hari ini gagal:", counted.error?.message);
      return { skipped: "error" };
    }

    let sent = 0;
    let handled = 0;
    for (let i = 0; i < due.length; i++) {
      const { order, d } = due[i];
      const col = EVENT_COLUMN[d.event];
      const iso = new Date(now()).toISOString();

      // Alamat tidak valid: tandai selesai (tanpa kirim) supaya tidak dibaca ulang terus.
      if (d.invalidEmail) {
        const c = await claim(order, col, CLAIM_STATUSES[d.event], iso);
        if (c.error) { log.error("[email] klaim gagal:", c.error.message); return { sent, skipped: "error" }; }
        if (c.won) log.warn(`[email] ${order.order_code}: alamat email tidak valid — ${d.event} dilewati`);
        handled++;
        continue;
      }

      if (state.sentToday >= cfg.dailyCap) {
        await alertCapOnce(t, due.length - handled);
        return { sent, skipped: "cap" };
      }

      // Bangun isi DULU: kalau template melempar error, belum ada yang diklaim.
      let mail;
      try {
        mail = buildEmail(order, d.event, d.variant);
      } catch (e) {
        log.error(`[email] ${order.order_code}: gagal menyusun email ${d.event}:`, e?.message || e);
        handled++;
        continue;
      }

      const c = await claim(order, col, CLAIM_STATUSES[d.event], iso);
      if (c.error) { log.error("[email] klaim gagal:", c.error.message); return { sent, skipped: "error" }; }
      handled++;
      if (!c.won) continue; // proses/sapuan lain sudah mengambilnya, atau status berubah

      const r = await sendViaResend(
        { apiKey: cfg.apiKey, from: cfg.from, replyTo: cfg.replyTo, to: d.to, ...mail, idempotencyKey: `${order.order_code}-${d.event}` },
        fetchImpl,
      );

      if (r.kind === "ok") {
        sent++;
        state.sentToday++;
        log.log(`[email] ${order.order_code}: ${d.event}${d.variant ? `/${d.variant}` : ""} terkirim`);
      } else if (r.kind === "reject") {
        // 4xx (alamat ditolak, dsb.) — klaim dipertahankan, tidak dicoba lagi.
        log.error(`[email] ${order.order_code}: ${d.event} DITOLAK Resend (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — tidak dicoba lagi`);
      } else {
        // Sementara (jaringan/5xx/429) atau konfigurasi (401/403): lepas klaim
        // supaya dicoba lagi, kecuali kejadiannya sudah lewat 24 jam.
        const at = eventTimeMs(order, d.event);
        const tooOld = Number.isFinite(at) && now() - at > MAX_EVENT_AGE_MS;
        if (tooOld) log.error(`[email] ${order.order_code}: ${d.event} gagal (HTTP ${r.status}) dan sudah lewat 24 jam — berhenti mencoba`);
        else await release(order, col, iso);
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
        log.warn(`[email] ${order.order_code}: ${d.event} gagal sementara (HTTP ${r.status}${r.detail ? ` ${r.detail}` : ""}) — dicoba lagi nanti`);
        return { sent, skipped: "retry" }; // jangan hujani Resend; sapuan berikutnya lanjut
      }

      if (sleepMs > 0 && i < due.length - 1) await new Promise((res) => setTimeout(res, sleepMs));
    }
    return { sent };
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

  return { sweep, state };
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
    log.log("✉️ Email pembeli: MATI (gateway masih sandbox — DOKU_ENV/IPAYMU_ENV bukan production)");
    return null;
  }
  if (cfg.startAtInvalid) log.warn("✉️ Email pembeli: MAIL_START_AT tidak valid — memakai waktu proses menyala");
  const db = deps.db || (await import("./supabase.js")).supabase;
  const notifyAdmin = deps.notifyAdmin || (await import("./telegram.js")).notifyAdmin;
  const outbox = createEmailOutbox({ db, notifyAdmin, cfg, fetchImpl: deps.fetchImpl, log });
  log.log(
    `✉️ Email pembeli: AKTIF — sapuan tiap ${Math.round(cfg.sweepMs / 1000)} dtk, batas ${cfg.dailyCap}/hari, ` +
      `hanya kejadian sejak ${new Date(cfg.startAtMs).toISOString()}`,
  );
  const timer = (deps.setInterval || setInterval)(() => {
    outbox.sweep().catch((e) => log.error("[email] sapuan error:", e?.message || e));
  }, cfg.sweepMs);
  return { outbox, timer };
}
