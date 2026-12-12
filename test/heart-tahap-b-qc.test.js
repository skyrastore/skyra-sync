// Perbaikan QC Tahap B: limit harian & slot worker, kunci cron single-instance,
// klaim worker wajib Google terverifikasi, retry Telegram + escape kutip, jadwal cron.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const L = await import("../src/heart/logic.js");
const A = await import("../src/heart/actions.js");
const N = await import("../src/heart/notify.js");

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121301_heart_core.sql");
const MIG3 = path.join(DIR, "migrations/2026121303_heart_qc_fixes.sql");
const MIG4 = path.join(DIR, "migrations/2026121304_heart_tahap_b_fixes.sql");
const RB4 = path.join(DIR, "rollback/2026121304_heart_tahap_b_fixes_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(MIG4) ? "PGlite/migrasi tidak tersedia" : false;
const STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, raw_app_meta_data jsonb);
create table public.orders (id uuid primary key, order_code text, game_slug text, created_at timestamptz default now(), status text);
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null, created_at timestamptz default now(), updated_at timestamptz default now());
`;
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const one = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];

// ── (1) limit harian: port updateDailyLimit ──
test("validateDailyLimit: 1..100 & ≤ paket pricelist (fallback qty<1200→25, lainnya 50)", () => {
  assert.deepEqual(L.validateDailyLimit(20, 1000, null), { ok: true, daily: 20, max: 25 });
  assert.equal(L.validateDailyLimit(26, 1000, null).ok, false);
  assert.match(L.validateDailyLimit(26, 1000, null).error, /Max 25\/day untuk qty 1000/);
  assert.equal(L.validateDailyLimit(50, 1500, null).ok, true);
  assert.equal(L.validateDailyLimit(75, 3000, 75).ok, true); // paket pricelist 75
  for (const bad of [0, -1, 101, 2.5, "", "abc", null]) assert.equal(L.validateDailyLimit(bad, 3000, 100).error, "Daily must be 1-100.", String(bad));
});

test("aksi worker baru terdaftar, bukan aksi baca", () => {
  for (const k of ["update_daily_limit", "set_product_status"]) {
    assert.equal(typeof A.HEART_WORKER_ACTIONS[k], "function", k);
    assert.equal(A.HEART_WORKER_READ_ACTIONS.has(k), false, k);
  }
});

test("guard resigning/nonaktif ditolak sebelum menyentuh DB", async () => {
  for (const status of ["resigning", "disabled"]) {
    const w = { id: U(1), name: "X", status };
    const a = await A.HEART_WORKER_ACTIONS.update_daily_limit(w, { order_id: U(2), daily: 10 }, { label: "t" });
    const b = await A.HEART_WORKER_ACTIONS.set_product_status(w, { product: "instant", status: "close" }, { label: "t" });
    assert.equal(a.status, 403);
    assert.equal(b.status, 403);
  }
});

test("set_product_status: validasi & idempoten (nilai sama → tanpa tulis DB)", async () => {
  const w = { id: U(1), name: "X", status: "active", open_instant: true, open_event: false };
  assert.equal((await A.HEART_WORKER_ACTIONS.set_product_status(w, { product: "vip", status: "open" }, {})).status, 400);
  assert.equal((await A.HEART_WORKER_ACTIONS.set_product_status(w, { product: "instant", status: "maybe" }, {})).status, 400);
  const r = await A.HEART_WORKER_ACTIONS.set_product_status(w, { product: "Heart Instant", status: "Open" }, {});
  assert.equal(r.ok, true);
  assert.equal(r.data.unchanged, true);
  const e = await A.HEART_WORKER_ACTIONS.set_product_status(w, { product: "event", status: "close" }, {});
  assert.equal(e.data.unchanged, true);
});

test("router menghormati slot tutup (availableWorkers/findWorker)", () => {
  const ws = [
    { id: "a", status: "active", work_status: "running", open_instant: false, limit_instant: 5 },
    { id: "b", status: "active", work_status: "running", open_instant: true, limit_instant: 5 },
  ];
  const r = L.findWorker(ws, "instant", {}, -1);
  assert.equal(r.worker?.id, "b");
  assert.equal(L.findWorker([ws[0]], "instant", {}, -1).worker, null);
});

// ── (6) kunci cron single-instance ──
function fakeCronDb() {
  const seen = new Set();
  return {
    from: () => ({
      insert: async ({ job, period }) => {
        const k = `${job}|${period}`;
        if (seen.has(k)) return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        seen.add(k);
        return { error: null };
      },
    }),
  };
}
test("claimCronRun: 2 instance / restart → hanya satu yang mengirim", async () => {
  const db = fakeCronDb();
  const [a, b] = await Promise.all([A.claimCronRun("monthly_payroll", "2026-11", db), A.claimCronRun("monthly_payroll", "2026-11", db)]);
  assert.equal([a.claimed, b.claimed].filter(Boolean).length, 1);
  assert.equal((await A.claimCronRun("monthly_payroll", "2026-11", db)).claimed, false); // restart
  assert.equal((await A.claimCronRun("monthly_payroll", "2026-12", db)).claimed, true); // periode baru
  assert.equal((await A.claimCronRun("daily_reminder", "2026-11", db)).claimed, true); // job lain
  // error lain (mis. tabel belum ada) → fail-closed
  const broken = { from: () => ({ insert: async () => ({ error: { code: "42P01", message: "relation does not exist" } }) }) };
  const x = await A.claimCronRun("daily_reminder", "2026-12-12", broken);
  assert.equal(x.claimed, false);
  assert.equal(x.error, true);
});

// ── (3) jadwal cron ──
test("jadwal cron: release tiap 5 menit, payroll tgl 1–7 tiap jam :05 WIB (bisa diulang)", () => {
  const src = fs.readFileSync(new URL("../src/heart/cron.js", import.meta.url), "utf8");
  assert.match(src, /cron\.schedule\("\*\/5 \* \* \* \*", run\("release"/);
  assert.match(src, /cron\.schedule\("5 \* 1-7 \* \*", run\("payroll"/);
  assert.match(src, /timezone: "Asia\/Jakarta"/);
});

// ── (8) Telegram ──
test("esc juga meng-escape tanda kutip", () => {
  assert.equal(N.esc(`<a href="x">&</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;");
});

test("call Telegram: retry 3x untuk jaringan/5xx/429, tidak untuk 4xx", async () => {
  const prev = process.env.HEART_TG_TOKEN;
  process.env.HEART_TG_TOKEN = "TEST:TOKEN";
  const warn = console.warn;
  const logs = [];
  console.warn = (...a) => logs.push(a.join(" "));
  try {
    let n = 0;
    const flaky = async () => {
      n++;
      if (n === 1) throw new Error("ECONNRESET");
      if (n === 2) return { status: 502, json: async () => ({ ok: false, error_code: 502, description: "Bad Gateway" }) };
      return { status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) };
    };
    const r = await N.call("sendMessage", { chat_id: 1, text: "x" }, { fetchImpl: flaky, delays: [0, 0] });
    assert.equal(r.ok, true);
    assert.equal(n, 3);

    let m = 0;
    const bad = async () => (m++, { status: 400, json: async () => ({ ok: false, error_code: 400, description: "chat not found" }) });
    assert.equal((await N.call("sendMessage", {}, { fetchImpl: bad, delays: [0, 0] })).ok, false);
    assert.equal(m, 1);

    let k = 0;
    const down = async () => {
      k++;
      throw new Error("down");
    };
    assert.equal((await N.call("sendMessage", {}, { fetchImpl: down, delays: [0, 0] })).ok, false);
    assert.equal(k, 3);
    assert.equal(logs.some((l) => l.includes("TEST:TOKEN")), false); // token tidak pernah di-log
  } finally {
    console.warn = warn;
    if (prev === undefined) delete process.env.HEART_TG_TOKEN;
    else process.env.HEART_TG_TOKEN = prev;
  }
});

// ── (5) + (6) SQL ──
test("migrasi 2026121304: klaim worker wajib Google terverifikasi + heart_cron_runs unik + rollback", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  await db.exec(fs.readFileSync(MIG3, "utf8"));
  await db.exec(fs.readFileSync(MIG4, "utf8"));
  const W = U(1);
  const users = [
    [U(11), "a@example.com", null, `{"provider":"google","providers":["google"]}`, "not_verified"],
    [U(12), "b@example.com", "now()", `{"provider":"email","providers":["email"]}`, "not_verified"],
    [U(13), "c@example.com", "now()", `{}`, "not_verified"],
    [U(14), "d@example.com", "now()", `{"provider":"email","providers":["email","google"]}`, true],
    [U(15), "e@example.com", "now()", `{"provider":"google","providers":["google"]}`, true],
  ];
  for (const [i, [id, email, conf, meta]] of users.entries()) {
    const wid = U(100 + i);
    await db.query(`insert into auth.users values ($1,$2,${conf ? "now()" : "null"},$3::jsonb)`, [id, email, meta]);
    await db.query(`insert into public.heart_workers (id, name) values ($1,$2)`, [wid, `W${i}`]);
    await db.query(`insert into public.heart_worker_whitelist (email, worker_id) values ($1,$2)`, [email, wid]);
  }
  for (const [id, email, , , want] of users) {
    const r = (await one(db, `select public.heart_claim_worker($1) r`, [id])).r;
    if (want === true) assert.equal(r.ok, true, email);
    else assert.equal(r.code, want, email);
  }
  assert.equal((await one(db, `select count(*)::int n from public.user_roles where role='worker'`)).n, 2);
  assert.equal((await one(db, `select public.heart_claim_worker($1) r`, [U(99)])).r.code, "no_user");

  await db.query(`insert into public.heart_cron_runs (job, period) values ('monthly_payroll','2026-11')`);
  await assert.rejects(db.query(`insert into public.heart_cron_runs (job, period) values ('monthly_payroll','2026-11')`), /duplicate key/);
  await db.query(`insert into public.heart_cron_runs (job, period) values ('daily_reminder','2026-11')`);
  assert.equal((await one(db, `select relrowsecurity r from pg_class where relname='heart_cron_runs'`)).r, true);

  // rollback bersih: tabel hilang, klaim kembali versi lama (tanpa cek verifikasi)
  await db.exec(fs.readFileSync(RB4, "utf8"));
  assert.equal((await one(db, `select to_regclass('public.heart_cron_runs') r`)).r, null);
  assert.equal((await one(db, `select public.heart_claim_worker($1) r`, [U(11)])).r.ok, true);
  void W;
});
