// ═══════════════════════════════════════════════════════════
// Joki (Sky) MODE BAYANGAN — inti sinkron inkremental (Tahap A).
// Pola src/heart/shadow.js + migrasi 2026121503: hash per baris di
// jsky_sync_state, hanya baris berubah yang dikirim (batch kecil, aman untuk
// statement_timeout 8 dtk PostgREST), baris yang hilang dari sumber dihapus
// (HANYA baris legacy), lalu jsky_migrate_actual() dicocokkan dengan angka
// sumber lewat jsky_migrate_compare(). Selisih → ulang sekali dengan hash
// dikosongkan; masih selisih → throw.
//
// Tahap B (bawah): penarikan snapshot dari Apps Script (joki_export) → redaksi
// (kredensial order Running dienkripsi di VPS lalu kolomnya dikosongkan) →
// planFromSnapshot → incrementalSync → kredensial/settings/WA group/blacklist;
// cron 30 menit + aksi admin jsky_shadow_sync / jsky_shadow_status.
// ═══════════════════════════════════════════════════════════
import * as M from "./migrate.js";
import { rowHash } from "../heart/shadow.js";
import { JOKI_DECISIONS } from "./migrate-decisions.js";

const VERIFIED = Symbol("jokiPlanVerified");

/**
 * Rencana + VERIFIKASI (murni, tanpa I/O) — pola heart planFromSnapshot.
 * Rekonsiliasi sheet→rencana, paritas payroll (port getPayrollMonthlyJoki) dan slot per order
 * wajib selisih 0; kalau tidak → throw (code 'reconcile') dan TIDAK ADA yang ditulis.
 */
export function planFromSnapshot(snap, opts = {}) {
  const decisions = "decisions" in opts ? opts.decisions : JOKI_DECISIONS;
  const plan = M.buildMigration(snap, decisions ? { decisions } : {});
  const v = M.verify(snap, plan);
  if (!v.ok) {
    const what = [
      ...v.reconcile.filter((r) => r.diff !== 0).map((r) => `${r.name}: ${r.diff}`),
      ...v.payroll.diffs.slice(0, 3).map((d) => `payroll ${d.worker} ${d.month} ${d.field}: ${d.diff}`),
      ...v.slots.mismatch.slice(0, 2).map((m) => `slot ${m.record}`),
    ].slice(0, 6).join("; ");
    const err = new Error(`rekonsiliasi tidak cocok — ${what}`);
    err.code = "reconcile";
    throw err;
  }
  Object.defineProperty(plan, VERIFIED, { value: true });
  return plan;
}
export const isVerifiedPlan = (plan) => !!plan?.[VERIFIED];

export const ROW_KEYS = {
  workers: (r) => r.name,
  orders: (r) => r.id,
  jsky_orders: (r) => r.order_id,
  proofs: (r) => r.legacy_key,
  finance: (r) => r.legacy_key,
};
export const SMALL_KINDS = ["rates", "promo_rules", "products"];
export const BATCH = { workers: 100, orders: 150, jsky_orders: 100, proofs: 400, finance: 300, delete: 500 };

async function rpc(db, fn, args) {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data;
}

/** Rencana tulis (murni): baris berubah + kunci hilang per jenis. */
export function diffPlan(payload, state) {
  const out = { upsert: {}, remove: {}, replace: {} };
  for (const [kind, keyOf] of Object.entries(ROW_KEYS)) {
    const old = state[kind] || {};
    const seen = new Set();
    const rows = [];
    for (const r of payload[kind] || []) {
      const key = keyOf(r);
      if (key == null || key === "") throw new Error(`sinkron: baris ${kind} tanpa kunci`);
      if (seen.has(String(key))) throw new Error(`sinkron: kunci ${kind} dobel (${key})`);
      seen.add(String(key));
      const h = rowHash(r);
      // Worker selalu ditulis: sheet lama = sumber kebenaran status/open.
      if (kind === "workers" || old[key] !== h) rows.push({ ...r, _key: String(key), _hash: h });
    }
    out.upsert[kind] = rows;
    out.remove[kind] = Object.keys(old).filter((k) => !seen.has(k));
  }
  for (const kind of SMALL_KINDS) {
    const h = rowHash(payload[kind] || []);
    if ((state[kind] || {})["*"] !== h) out.replace[kind] = { rows: payload[kind] || [], hash: h };
  }
  return out;
}

async function applyDiff(db, d, batch, stats) {
  const up = async (kind) => {
    for (const part of M.chunk(d.upsert[kind] || [], batch[kind] || 200)) {
      await rpc(db, "jsky_sync_upsert", { p_kind: kind, p_rows: part });
      stats.upserted[kind] = (stats.upserted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  const del = async (kind) => {
    for (const part of M.chunk(d.remove[kind] || [], batch.delete)) {
      await rpc(db, "jsky_sync_delete", { p_kind: kind, p_keys: part });
      stats.deleted[kind] = (stats.deleted[kind] || 0) + part.length;
      stats.rpc++;
    }
  };
  // Urutan menjaga FK: konfigurasi → worker → order → jsky_orders → (hapus dulu, lalu upsert) foto/finance
  // → order lama yang hilang dari sumber (setelah fotonya terhapus).
  for (const [kind, v] of Object.entries(d.replace)) {
    await rpc(db, "jsky_sync_replace", { p_kind: kind, p_rows: v.rows, p_hash: v.hash });
    stats.replaced.push(kind);
    stats.rpc++;
  }
  await up("workers");
  await up("orders");
  await up("jsky_orders");
  for (const kind of ["proofs", "finance"]) {
    await del(kind);
    await up(kind);
  }
  await del("jsky_orders");
}

/** Sinkron inkremental satu kali. Kembalikan { ok, actual, expected, writes, stats, retried }. */
export async function incrementalSync(db, plan, { batch = BATCH } = {}) {
  // Wajib lewat planFromSnapshot (rekonsiliasi + paritas payroll + slot = 0) sebelum menulis apa pun.
  if (!isVerifiedPlan(plan)) throw Object.assign(new Error("rencana belum diverifikasi — pakai planFromSnapshot(snapshot)"), { code: "unverified" });
  const payload = M.stagePayload(plan);
  const expected = payload.expected[0];
  await rpc(db, "jsky_sync_guard", {});
  const run = async () => {
    const state = {};
    for (const kind of [...Object.keys(ROW_KEYS), ...SMALL_KINDS]) state[kind] = (await rpc(db, "jsky_sync_state_get", { p_kind: kind })) || {};
    const d = diffPlan(payload, state);
    const stats = { upserted: {}, deleted: {}, replaced: [], rpc: 0 };
    await applyDiff(db, d, batch, stats);
    const actual = await rpc(db, "jsky_migrate_actual", {});
    const bad = await rpc(db, "jsky_migrate_compare", { p_act: actual, p_exp: expected });
    return { actual, stats, bad };
  };
  let r = await run();
  let retried = false;
  if (r.bad) {
    retried = true;
    await rpc(db, "jsky_sync_reset_state", {});
    r = await run();
  }
  if (r.bad) {
    const err = new Error(`verifikasi GAGAL →${r.bad}`);
    err.code = "verify";
    throw err;
  }
  const writes = Object.entries(r.stats.upserted).filter(([k]) => k !== "workers").reduce((a, [, b]) => a + b, 0) + Object.values(r.stats.deleted).reduce((a, b) => a + b, 0) + r.stats.replaced.length;
  return { ok: true, actual: r.actual, expected, writes, stats: r.stats, retried };
}


// ═══════════════════════════════════════════════════════════
// TAHAP B — runShadowSync (pola src/heart/shadow.js)
// ═══════════════════════════════════════════════════════════
import * as C from "./cred.js";
import { looksLikeCredential } from "./redact.js";
import { jokiShadow } from "./enabled.js";

export const SHADOW_TABS = ["JOKI_ORDERS", "Archive_JokiOrders", "JOKI_PROOF", "PriceList", "JokiWorkers", "WorkerRates", "JokiFinance", "PromoRules", "Vouchers", "ResignAudit"];
// Kunci Settings lama yang aman (DESIGN §5) + Blacklist/Resigned Names (bukan rahasia).
export const SAFE_SETTING_KEYS = ["Store Open", "Sky Reset Hour", "Auto Cancel Unpaid Hours", "Joki Rate Mode", "Joki Worker Pct", "Blacklist", "Resigned Names"];
export const SAFE_SETTING_RE = /^(WA Group .{1,40} URL|WA Group URL|Announcement( ID| EN| Expires)?)$/;
export const safeSettingKey = (k) => (SAFE_SETTING_KEYS.includes(k) || SAFE_SETTING_RE.test(k)) && !/pin|token|secret|password|api/i.test(k);
const ALERT_EVERY_MS = 6 * 3600 * 1000;
const CI = { CRED: 7, LOGIN: 5, PLATFORM: 6, STATUS: 10, RECORD: 0 };

export async function fetchJokiSnapshot({ fetchImpl = fetch, env = process.env } = {}) {
  // joki_export membawa kredensial order Running → kunci KHUSUS (Script Property JOKI_EXPORT_KEY di
  // Apps Script, env JOKI_EXPORT_KEY hanya di .env VPS). SECRET umum (juga ada di Cloudflare) ditolak.
  const url = env.APPS_SCRIPT_URL;
  const exportKey = env.JOKI_EXPORT_KEY;
  if (!url || !exportKey) throw new Error("APPS_SCRIPT_URL / JOKI_EXPORT_KEY belum di-set");
  if (env.APPS_SCRIPT_SECRET && exportKey === env.APPS_SCRIPT_SECRET) throw new Error("JOKI_EXPORT_KEY tidak boleh sama dengan APPS_SCRIPT_SECRET");
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "joki_export", export_key: exportKey, tabs: SHADOW_TABS, settings: SAFE_SETTING_KEYS }),
    redirect: "follow",
  });
  const data = await res.json();
  if (!data || data.error || data.ok === false) throw new Error(`Apps Script: ${data?.error || data?.message || "respons tidak valid"}`);
  const snap = {};
  for (const t of SHADOW_TABS) if (Array.isArray(data.tabs?.[t])) snap[t] = data.tabs[t];
  for (const t of ["JOKI_ORDERS", "JOKI_PROOF", "JokiWorkers", "JokiFinance", "PriceList", "WorkerRates"]) if (!Array.isArray(snap[t])) throw new Error(`snapshot: tab ${t} tidak ada`);
  snap.Settings_safe = Object.fromEntries(Object.entries(data.settings || {}).filter(([k]) => safeSettingKey(k)));
  return snap;
}

/**
 * Redaksi snapshot (murni). Kredensial order Running (Via Login) DIAMBIL lalu kolom Credentials
 * SEMUA baris diganti penanda (friend code Via Gandeng tetap). Kembalikan {snap, creds:[{record, cred}]}.
 * Isi kredensial tidak pernah keluar dari fungsi ini kecuali ke encryptCred.
 */
export function redactSnapshot(snap) {
  const out = { ...snap };
  const creds = [];
  for (const tab of ["JOKI_ORDERS", "Archive_JokiOrders"]) {
    if (!Array.isArray(snap[tab])) continue;
    out[tab] = snap[tab].map((row, i) => {
      if (i === 0 || !Array.isArray(row)) return row;
      const r = [...row];
      const lm = String(r[CI.LOGIN] || "");
      const cell = String(r[CI.CRED] ?? "");
      if (lm === "Via Login") {
        if (tab === "JOKI_ORDERS" && String(r[CI.STATUS] || "") === "Running") {
          const c = C.parseLegacyCred(cell, lm, r[CI.PLATFORM]);
          if (c) creds.push({ record: String(r[CI.RECORD] || "").trim(), cred: c });
        }
        const sep = cell.indexOf("||");
        r[CI.CRED] = sep >= 0 ? `${cell.slice(0, sep)}||[x]` : "";
      } else if (cell && looksLikeCredential(cell)) {
        const sep = cell.indexOf("||");
        r[CI.CRED] = sep >= 0 ? `${cell.slice(0, sep)}||***` : "";
      }
      return r;
    });
  }
  delete out.Settings; // tab Settings lama tidak pernah dipakai
  return { snap: out, creds };
}

/** Settings aman lama → jsky_settings / worker WA group / blacklist (murni). */
export function settingsFromSafe(safe = {}) {
  const kv = {};
  const num = (v, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? String(n) : null;
  };
  if (safe["Store Open"] !== undefined) kv.store_open = String(safe["Store Open"]).toLowerCase() === "false" ? "false" : "true";
  if (safe["Sky Reset Hour"] !== undefined && num(parseInt(safe["Sky Reset Hour"], 10), 0, 23)) kv.reset_hour_wib = num(parseInt(safe["Sky Reset Hour"], 10), 0, 23);
  if (safe["Auto Cancel Unpaid Hours"] !== undefined && num(safe["Auto Cancel Unpaid Hours"], 1, 719)) kv.auto_cancel_hours = num(safe["Auto Cancel Unpaid Hours"], 1, 719);
  if (safe["Joki Rate Mode"] !== undefined) kv.rate_mode = String(safe["Joki Rate Mode"]).toLowerCase().trim() === "percentage" ? "percentage" : "perservice";
  if (safe["Joki Worker Pct"] !== undefined && num(safe["Joki Worker Pct"], 1, 99)) kv.worker_pct = num(safe["Joki Worker Pct"], 1, 99);
  const ann = safe["Announcement ID"] ?? safe.Announcement;
  if (ann !== undefined) kv.announcement = String(ann || "").slice(0, 500);
  if (safe["Announcement EN"] !== undefined) kv.announcement_en = String(safe["Announcement EN"] || "").slice(0, 500);
  if (safe["Announcement Expires"] !== undefined) kv.announcement_expires_at = String(safe["Announcement Expires"] || "").slice(0, 40);
  const wa = {};
  for (const [k, v] of Object.entries(safe)) {
    const m = k.match(/^WA Group (.{1,40}) URL$/);
    if (m && /^https?:\/\//i.test(String(v || "").trim())) wa[m[1].trim()] = String(v).trim().slice(0, 300);
  }
  const blacklist = String(safe.Blacklist || "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => x.replace(/^\+/, "").replace(/^0+/, "").slice(0, 100));
  return { settings: kv, wa, default_wa: /^https?:\/\//i.test(String(safe["WA Group URL"] || "")) ? String(safe["WA Group URL"]).trim() : null, blacklist: [...new Set(blacklist)] };
}

const LEGACY_BL_REASON = "[sheet lama]";
async function applyExtras(db, snapSafe, creds, env) {
  const x = settingsFromSafe(snapSafe);
  const now = new Date().toISOString();
  const rows = Object.entries(x.settings).map(([key, value]) => ({ key, value, updated_at: now }));
  if (rows.length) await db.from("jsky_settings").upsert(rows);
  for (const [name, url] of Object.entries(x.wa)) await db.from("jsky_workers").update({ wa_group_url: url }).eq("name", name);
  // Blacklist lama: diganti utuh (hanya baris bertanda sheet lama; entri panel baru tidak disentuh).
  await db.from("jsky_blacklist").delete().eq("reason", LEGACY_BL_REASON);
  if (x.blacklist.length) await db.from("jsky_blacklist").insert(x.blacklist.map((c) => ({ contact: c, reason: LEGACY_BL_REASON })));
  // Kredensial order Running: enkripsi di VPS (hanya bila berubah — HMAC berkunci di jsky_sync_state).
  const stats = { cred_written: 0, cred_purged: 0, cred_skipped: 0 };
  if (!C.credConfigured(env)) {
    stats.cred_skipped = creds.length;
  } else {
    const { data: st } = await db.from("jsky_sync_state").select("key, hash").eq("kind", "cred");
    const old = Object.fromEntries((st || []).map((r) => [r.key, r.hash]));
    const seen = new Set();
    for (const { record, cred } of creds) {
      const oid = M.legacyUuid(record);
      seen.add(oid);
      const fp = C.credFingerprint(cred, env);
      if (old[oid] === fp) continue;
      const cipher = C.encryptCred({ ...cred, oid }, null, env);
      const { error } = await db.from("jsky_credentials").upsert({ order_id: oid, ciphertext: cipher, purge_after: null, purged_at: null });
      if (error) throw new Error(`kredensial: ${error.message}`);
      await db.from("jsky_sync_state").upsert({ kind: "cred", key: oid, hash: fp, updated_at: now });
      stats.cred_written++;
    }
    // Order lama yang tidak Running lagi → kredensial dihapus sekarang (DESIGN §3).
    for (const oid of Object.keys(old)) {
      if (seen.has(oid)) continue;
      await db.from("jsky_credentials").update({ ciphertext: null, purged_at: now, purge_after: now }).eq("order_id", oid).is("purged_at", null);
      await db.from("jsky_sync_state").delete().eq("kind", "cred").eq("key", oid);
      stats.cred_purged++;
    }
  }
  return { ...stats, settings: rows.length, wa: Object.keys(x.wa).length, blacklist: x.blacklist.length };
}

let running = null;
async function readShadowSettings(db) {
  const { data } = await db.from("jsky_settings").select("key, value").like("key", "shadow_%");
  return Object.fromEntries((data || []).map((r) => [r.key, r.value]));
}
async function writeShadowSettings(db, kv) {
  const now = new Date().toISOString();
  const rows = Object.entries(kv).map(([key, value]) => ({ key, value: value == null ? null : String(value), updated_at: now }));
  if (rows.length) await db.from("jsky_settings").upsert(rows);
}
const AUDIT_KEYS = ["orders", "jsky_orders", "running", "proofs", "finance", "sum_price_idr", "sum_worker_cost"];
export const shortActual = (a) => Object.fromEntries(AUDIT_KEYS.map((k) => [k, a?.[k] ?? null]));

/** Satu kali sinkron bayangan. deps (tes): { db, fetchImpl, env, recordAlert, now, snapshot, decisions }. */
export async function runShadowSync({ label = "manual", actor = null, deps = {} } = {}) {
  if (running) return running;
  running = (async () => {
    const env = deps.env || process.env;
    const db = deps.db || (await import("../supabase.js")).supabase;
    const now = deps.now ? deps.now() : new Date();
    const prev = await readShadowSettings(db).catch(() => ({}));
    const t0 = Date.now();
    try {
      const raw = deps.snapshot || (await fetchJokiSnapshot({ fetchImpl: deps.fetchImpl, env }));
      const { snap, creds } = redactSnapshot(raw);
      const plan = planFromSnapshot(snap, "decisions" in deps ? { decisions: deps.decisions } : {});
      const res = await incrementalSync(db, plan);
      const extra = await applyExtras(db, raw.Settings_safe || {}, creds, env);
      const actual = shortActual(res.actual);
      const changed = prev.shadow_last_actual !== JSON.stringify(actual);
      await writeShadowSettings(db, { shadow_last_sync_at: now.toISOString(), shadow_last_ok_at: now.toISOString(), shadow_last_error: "", shadow_last_actual: JSON.stringify(actual) });
      if (changed || actor || extra.cred_written || extra.cred_purged) {
        await db.from("admin_audit_log").insert({ admin_user_id: actor?.user_id || null, admin_label: actor?.label || "mode bayangan", source: "jsky_shadow", action: "jsky_shadow_sync", after: { label, actual, writes: res.writes, retried: res.retried, extra, ms: Date.now() - t0 } });
      }
      return { ok: true, message: `Sinkron OK (${actual.jsky_orders} order, ${actual.running} berjalan, ${res.writes} baris berubah, kredensial ${extra.cred_written} baru/${extra.cred_purged} dihapus${extra.cred_skipped ? `, ${extra.cred_skipped} DILEWATI (kunci belum dipasang)` : ""}, ${((Date.now() - t0) / 1000).toFixed(1)} dtk)`, data: { actual, changed, writes: res.writes, extra, at: now.toISOString() } };
    } catch (e) {
      const msg = String(e?.message || e).replace(/(token|secret|pin|password)\s*[=:]\s*\S+/gi, "$1=***").slice(0, 300);
      await writeShadowSettings(db, { shadow_last_sync_at: now.toISOString(), shadow_last_error: msg }).catch(() => {});
      const lastAlert = Date.parse(prev.shadow_last_alert_at || "") || 0;
      if (now.getTime() - lastAlert > ALERT_EVERY_MS) {
        try {
          const rec = deps.recordAlert || (await import("../admin-alerts.js")).recordAlert;
          await rec(`Sinkron Joki (mode bayangan) gagal: ${msg}. Data panel Joki memakai hasil sinkron terakhir yang berhasil.`, { kind: "joki_shadow", level: "important", title: "Sinkron Joki (mode bayangan) gagal" });
          await writeShadowSettings(db, { shadow_last_alert_at: now.toISOString() });
        } catch {}
      }
      return { ok: false, message: `Sinkron gagal: ${msg}`, data: { at: now.toISOString() } };
    }
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

export async function shadowStatus(db, env = process.env) {
  if (!jokiShadow(env)) return { on: false };
  const s = await readShadowSettings(db).catch(() => ({}));
  return { on: true, last_sync_at: s.shadow_last_sync_at || null, last_ok_at: s.shadow_last_ok_at || null, last_error: s.shadow_last_error || null };
}
