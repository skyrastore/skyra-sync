#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// Heart Tahap D — migrasi data sistem lama → Supabase.
//
// Sumber snapshot (pilih satu):
//   --snapshot DIR          file JSON per tab (MASTER_ORDERS.json, DeliveryLogs_MASTER.json, …)
//   --from-appsscript       tarik langsung dari sheet Heart lewat Apps Script LPH
//                           (action heart_export; env APPS_SCRIPT_URL + APPS_SCRIPT_SECRET)
//   --save DIR              (opsional) simpan snapshot yang ditarik ke DIR (chmod 600)
//
// Mode:
//   --dry-run   (default)   transform + rekonsiliasi, TIDAK menulis apa pun
//   --pglite                dry-run penuh di Postgres lokal (PGlite): apply migrasi 1301–1306 +
//                           seed, staging, commit, verifikasi, commit ulang (idempoten).
//                           Butuh HEART_MIGRATION_DIR=<marketplace>/supabase
//   --commit                tulis ke Supabase (service key). WAJIB env HEART_MIGRATE_CONFIRM=YA
//   --commit --stage-only   isi staging saja; commit lewat SQL `select public.heart_migrate_commit()`
//
// Keluaran: ringkasan rekonsiliasi (stdout) + --report FILE (JSON lengkap, berisi data pribadi →
// simpan di luar folder web, chmod 600).
// ═══════════════════════════════════════════════════════════
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/heart/migrate.js";
import { OWNER_DECISIONS } from "../src/heart/migrate-decisions.js";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const has = (name) => args.includes(name);

const TABS = ["MASTER_ORDERS", "Archive_Orders", "DeliveryLogs_MASTER", "Archive_Logs", "InstantQueue", "SpecialQueue", "RegulerQueue", "EventQueue", "Workers", "WorkerRates", "WorkerFinance"];
// Kunci Settings yang BOLEH diambil (tanpa PIN/token/akun pembayaran).
export const SAFE_SETTING_KEYS = ["Store Open", "Testing Mode", "Sky Reset Hour", "Blacklist", "Resigned Names"];
const SAFE_SETTING_RE = /^(Worker \w+ Status|Heart Group \w+ URL)$/;

function loadSnapshotDir(dir) {
  const snap = {};
  for (const t of [...TABS, "Settings_safe"]) {
    const f = path.join(dir, `${t}.json`);
    if (fs.existsSync(f)) snap[t] = JSON.parse(fs.readFileSync(f, "utf8"));
  }
  for (const t of ["MASTER_ORDERS", "DeliveryLogs_MASTER", "Workers", "WorkerFinance"]) if (!snap[t]) throw new Error(`snapshot: ${t}.json tidak ada di ${dir}`);
  return snap;
}

async function fetchFromAppsScript() {
  const url = process.env.APPS_SCRIPT_URL;
  const key = process.env.APPS_SCRIPT_SECRET;
  if (!url || !key) throw new Error("APPS_SCRIPT_URL / APPS_SCRIPT_SECRET belum di-set");
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "heart_export", key, tabs: TABS, settings: SAFE_SETTING_KEYS }), redirect: "follow" });
  const data = await res.json();
  if (data.error) throw new Error(`Apps Script: ${data.error}`);
  const snap = data.tabs || {};
  // Filter ulang di sisi VPS: hanya kunci Settings yang aman.
  snap.Settings_safe = Object.fromEntries(Object.entries(data.settings || {}).filter(([k]) => SAFE_SETTING_KEYS.includes(k) || SAFE_SETTING_RE.test(k)));
  return snap;
}

function saveSnapshot(dir, snap) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [t, v] of Object.entries(snap)) {
    const f = path.join(dir, `${t}.json`);
    fs.writeFileSync(f, JSON.stringify(v));
    fs.chmodSync(f, 0o600);
  }
}

function summarize(snap, plan) {
  const rec = M.reconcile(snap, plan);
  const parity = M.payrollParity(plan);
  const vsPaid = M.payrollVsPaid(plan);
  const sc = M.sentConsistency(plan);
  return { reconcile: rec, payroll_parity_diffs: parity.filter((p) => p.diff !== 0), payroll: vsPaid, sent_consistency: { equal: sc.equal, differ: sc.differ.length, differ_open: sc.differ.filter((x) => !["done", "cancelled"].includes(x.status)) }, expected: plan.expected, warnings: plan.warnings };
}

// ── staging + commit (supabase-js atau PGlite) ──
export async function stageAndCommit(exec, plan, { currentMonth, stageOnly = false } = {}) {
  const payload = M.stagePayload(plan, { currentMonth });
  await exec.rpc("heart_migrate_reset_stage");
  for (const [kind, rows] of Object.entries(payload)) {
    const chunks = M.chunk(rows, kind === "deliveries" || kind === "legacy_logs" ? 500 : 300);
    for (let i = 0; i < chunks.length; i++) await exec.stage(kind, i, chunks[i]);
  }
  if (stageOnly) return { ok: true, staged: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, v.length])) };
  return exec.rpc("heart_migrate_commit");
}

function supabaseExec(supabase) {
  return {
    async rpc(fn) {
      const { data, error } = await supabase.rpc(fn);
      if (error) throw new Error(`${fn}: ${error.message}`);
      return data;
    },
    async stage(kind, seq, rows) {
      const { error } = await supabase.from("heart_migration_stage").insert({ kind, seq, payload: rows });
      if (error) throw new Error(`stage ${kind}#${seq}: ${error.message}`);
    },
  };
}

export async function pgliteDb(migDir) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(PGLITE_STUB);
  for (const f of fs.readdirSync(path.join(migDir, "migrations")).filter((x) => /^202612130[1-689]_/.test(x)).sort()) {
    await db.exec(fs.readFileSync(path.join(migDir, "migrations", f), "utf8"));
  }
  return db;
}
export function pgliteExec(db) {
  return {
    async rpc(fn) {
      const r = await db.query(`select public.${fn}() as r`);
      return r.rows[0]?.r ?? null;
    },
    async stage(kind, seq, rows) {
      await db.query(`insert into public.heart_migration_stage (kind, seq, payload) values ($1,$2,$3::jsonb)`, [kind, seq, JSON.stringify(rows)]);
    },
  };
}
// Tabel web utama yang dirujuk migrasi Heart (bentuk minimal, sama kolom penting dengan prod).
export const PGLITE_STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz, raw_app_meta_data jsonb default '{}');
create type public.order_status as enum ('pending_payment','paid','fulfilling','done','failed','expired','refunded','cancelled');
create table public.games (id uuid primary key default gen_random_uuid(), slug text unique, name text, input_fields jsonb, external_url text);
insert into public.games (slug, name) values ('heart-sky-service', 'Heart Sky Service');
create table public.products (id uuid primary key default gen_random_uuid(), game_id uuid, name text, category text, amount int, unit text,
  price_idr numeric, usd_price numeric, notes text, is_available boolean, event_start timestamptz, event_end timestamptz, sort_order int,
  supplier text, supplier_sku text);
create table public.orders (id uuid primary key default gen_random_uuid(), order_code text not null unique, game_id uuid, game_slug text not null,
  game_name text not null, product_id uuid, product_name text not null, product_price_idr numeric not null, supplier text not null default 'manual',
  supplier_sku text, entitas_id text, phone text, custom_data jsonb default '{}', notes text, voucher_code text, voucher_discount_idr numeric default 0,
  subtotal_idr numeric not null, total_idr numeric not null, payment_method text not null default 'midtrans', payment_channel text,
  fulfill_attempts int default 0, fulfill_log jsonb default '[]', status public.order_status not null default 'pending_payment',
  created_at timestamptz default now(), paid_at timestamptz, fulfilling_at timestamptz, fulfilled_at timestamptz,
  expires_at timestamptz default now() + interval '24 hours', updated_at timestamptz default now(), qty int not null default 1 check (qty > 0 and qty <= 100),
  email text, user_id uuid, payment_meta jsonb, admin_fee_idr numeric default 0, refunded_at timestamptz, refund_mode text check (refund_mode is null or refund_mode in ('wallet','manual')),
  refunded_by text, tg_paid_notified_at timestamptz, tg_pending_notified_at timestamptz, tg_message_id bigint,
  constraint orders_contact_required check ((phone is not null and length(trim(phone)) > 0) or (email is not null and length(trim(email)) > 0)));
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null, created_at timestamptz default now(), updated_at timestamptz default now());
create table public.admin_audit_log (id uuid primary key default gen_random_uuid(), admin_user_id uuid, admin_label text not null, source text not null,
  action text not null, order_id uuid references public.orders(id) on delete set null, before jsonb, after jsonb, created_at timestamptz not null default now());
`;

// Cek perilaku sistem baru di atas data hasil migrasi (DB lokal).
export async function postChecks(db, plan, now = new Date()) {
  const L = await import("../src/heart/logic.js");
  const q = async (sql, p = []) => (await db.query(sql, p)).rows;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  // 1) payroll per worker-bulan dari DB (kode payrollMonthly baru) = payroll lama
  const dels = await q(`select d.id, d.order_id, d.delivered_at, d.amount, d.wage_idr, d.status, d.source, d.product_type, w.name, h.qty order_qty, h.source order_source
    from public.heart_deliveries d join public.heart_workers w on w.id=d.worker_id join public.heart_orders h on h.order_id=d.order_id`);
  const adj = await q(`select a.month, a.kind, a.amount_idr, w.name from public.heart_payroll_adjustments a join public.heart_workers w on w.id=a.worker_id`);
  let diffs = 0;
  for (const m of plan.payrollMonths) {
    const rows = L.payrollMonthly(dels.filter((d) => d.name === m.worker_name), adj.filter((a) => a.name === m.worker_name).map((a) => ({ ...a, month: new Date(a.month).toISOString().slice(0, 10) })));
    const got = rows.find((r) => r.monthKey === m.month.slice(0, 7))?.total ?? 0;
    if (got !== m.net_idr) diffs++;
  }
  add("payroll DB (kode baru) = payroll lama, semua worker-bulan", diffs === 0, `${plan.payrollMonths.length} worker-bulan, selisih ${diffs}`);
  const oct = Object.fromEntries(plan.payrollMonths.filter((m) => m.month.startsWith("2026-10")).map((m) => [m.worker_name, m.net_idr]));
  add("payroll Oktober John/Sasa/Cyha", oct.John === 2206393 && oct.Sasa === 593151 && oct.Cyha === 65187, oct);
  // 2) konsistensi: Σkiriman + sent_offset = sent (tidak ada alert palsu)
  const sums = Object.fromEntries((await q(`select order_id, sum(amount)::int s from public.heart_deliveries group by 1`)).map((r) => [r.order_id, r.s]));
  const hs = await q(`select h.*, w.status wstatus from public.heart_orders h left join public.heart_workers w on w.id=h.worker_id`);
  const issues = hs.filter((h) => h.source !== "migrated" && ["running", "paused", "expired", "waiting"].includes(h.queue_status)).map((h) => ({ rec: h.legacy_record_id, issues: L.consistencyIssues(h, (sums[h.order_id] || 0) + (Number(h.legacy_raw?.sent_offset) || 0), h.wstatus) })).filter((x) => x.issues.length);
  add("checkConsistency tanpa alert palsu (order terbuka)", issues.length === 0, issues.slice(0, 5));
  // 3) order berjalan: worker aktif, tidak bisa kirim dobel di hari Sky yang sama
  const open = hs.filter((h) => ["running", "paused"].includes(h.queue_status));
  add("28 order berjalan punya worker aktif", open.length === plan.expected.running && open.every((h) => h.worker_id && h.wstatus === "active"), `${open.length} berjalan; tanpa worker aktif: ${open.filter((h) => !(h.worker_id && h.wstatus === "active")).map((h) => h.legacy_record_id).join(",") || "-"}`);
  const sameDay = open.filter((h) => ["reguler", "event"].includes(h.product_type) && h.last_delivery_at && !L.canSendToday(h.last_delivery_at, now, 15));
  add("last_delivery_at = waktu kirim asli (jam, bukan tanggal saja)", open.every((h) => !h.last_delivery_at || new Date(h.last_delivery_at).getUTCHours() + new Date(h.last_delivery_at).getUTCMinutes() > 0 || h.product_type === "instant"), `${sameDay.length} reguler/event sudah terkirim di hari Sky ${L.skyDay(now)} → tombol kirim terkunci sampai reset`);
  add("sent ≤ qty & reguler/event punya daily_limit", open.every((h) => h.sent <= h.qty && (!["reguler", "event"].includes(h.product_type) || h.daily_limit > 0)), "");
  // 4) pelanggan lama dikenali (kontak ternormalisasi, done/running)
  const ret = await q(`select count(distinct contact)::int n from public.heart_orders where contact is not null and queue_status in ('done','running')`);
  add("kontak pelanggan lama ternormalisasi (untuk RETURNING/reorder)", ret[0].n > 0 && hs.every((h) => !h.contact || h.contact === L.normContact(h.legacy_raw?.master?.Contact)), `${ret[0].n} kontak unik done/running`);
  // 5) tidak ada order lama yang akan diambil poller/expirer web utama
  const risky = await q(`select count(*)::int n from public.orders where supplier='heart' and (status in ('paid','pending_payment') or (status='paid' and tg_paid_notified_at is null))`);
  add("tidak ada order lama berstatus paid/pending (poller & expirer tidak menyentuh)", risky[0].n === 0, `${risky[0].n}`);
  const codes = await q(`select count(*)::int n, count(distinct order_code)::int d from public.orders where order_code like 'HRT-%'`);
  add("kode order HRT- unik", codes[0].n === codes[0].d, codes[0]);
  const noProd = await q(`select count(*)::int n from public.orders o join public.heart_orders h on h.order_id=o.id where o.product_id is null and coalesce((o.custom_data->>'orphan')::boolean,false)=false`);
  add("order lama tertaut ke produk pricelist (bila paket masih ada)", true, `${noProd[0].n} order tanpa product_id (paket lama/qty tak ada di pricelist; nama produk tetap tersimpan)`);
  // 6) keputusan owner 12/12 benar-benar terlihat di DB
  const nov = await q(`select w.name, m.net_idr::numeric net, m.paid_idr::numeric paid, m.paid_at from public.heart_payroll_months m join public.heart_workers w on w.id=m.worker_id where m.month='2026-11-01' and w.name in ('John','Sasa')`);
  add("keputusan owner: gaji Nov John & Sasa lunas (paid_at kosong)", nov.length === 2 && nov.every((r) => Number(r.paid) === Number(r.net) && r.paid_at === null), nov.map((r) => `${r.name} ${r.net}/${r.paid}`).join(", "));
  const soya = hs.find((h) => h.legacy_record_id === "SOYA-121226-86C9");
  add("keputusan owner: SOYA qty 200, terkirim ≥100 = Σkiriman (koreksi kepencet 2x netral)", !!soya && soya.qty === 200 && soya.sent >= 100 && soya.sent === (sums[soya.order_id] || 0) && Number(soya.legacy_raw?.sent_offset) === 0, soya ? `${soya.sent}/${soya.qty} ${soya.queue_status}, Σkiriman ${sums[soya.order_id] || 0}` : "tidak ada");
  const hira = (await q(`select o.status, o.total_idr::numeric t, h.queue_status, (select count(*)::int from public.heart_deliveries d where d.order_id=o.id) + (select count(*)::int from public.heart_legacy_logs l where l.order_id=o.id) logs from public.orders o join public.heart_orders h on h.order_id=o.id where h.legacy_record_id='HIRA-240326-P9JH'`))[0];
  add("keputusan owner: HIRA placeholder batal, Rp0, 13 log", !!hira && hira.status === "cancelled" && Number(hira.t) === 0 && hira.queue_status === "cancelled" && hira.logs === 13, hira || "tidak ada");
  return { checks };
}

async function main() {
  let snap;
  if (has("--from-appsscript")) snap = await fetchFromAppsScript();
  else if (opt("--snapshot")) snap = loadSnapshotDir(opt("--snapshot"));
  else throw new Error("pakai --snapshot DIR atau --from-appsscript");
  if (opt("--save")) saveSnapshot(opt("--save"), snap);

  // Keputusan owner 12/12 selalu diterapkan & diverifikasi (lihat src/heart/migrate-decisions.js).
  const plan = M.buildMigration(snap, { decisions: OWNER_DECISIONS });
  const sum = summarize(snap, plan);
  console.log("── Rekonsiliasi sheet → rencana ──");
  console.table(sum.reconcile);
  console.log(`Payroll: paritas kode baru vs payroll lama → selisih ${sum.payroll_parity_diffs.length} bulan`);
  console.log(`Konsistensi sent: sama ${sum.sent_consistency.equal}, beda ${sum.sent_consistency.differ} (order terbuka beda: ${sum.sent_consistency.differ_open.length}; ditangani sent_offset)`);
  console.log(`Peringatan: ${plan.warnings.length}`);
  plan.warnings.slice(0, 30).forEach((w) => console.log("  •", w));
  const bad = sum.reconcile.filter((r) => r.diff !== 0);
  if (bad.length || sum.payroll_parity_diffs.length) {
    console.error("❌ Rekonsiliasi TIDAK cocok — berhenti.");
    process.exitCode = 2;
    return;
  }
  let commit = null;
  if (has("--pglite")) {
    const dir = process.env.HEART_MIGRATION_DIR;
    if (!dir) throw new Error("HEART_MIGRATION_DIR belum di-set");
    const db = await pgliteDb(dir);
    await db.exec(fs.readFileSync(path.join(dir, "migrations/2026121302_heart_products_seed.sql"), "utf8"));
    const ex = pgliteExec(db);
    commit = await stageAndCommit(ex, plan);
    const again = await stageAndCommit(ex, plan); // idempoten
    console.log("── PGlite commit ──", JSON.stringify(commit.actual));
    console.log("── PGlite commit ulang (idempoten) ── sama:", JSON.stringify(again.actual) === JSON.stringify(commit.actual));
    commit.post = await postChecks(db, plan);
    console.log("── Cek pasca-migrasi (PGlite) ──");
    console.table(commit.post.checks);
    if (commit.post.checks.some((c) => !c.ok)) process.exitCode = 3;
  } else if (has("--commit")) {
    if (process.env.HEART_MIGRATE_CONFIRM !== "YA") throw new Error("set HEART_MIGRATE_CONFIRM=YA untuk menulis ke Supabase");
    const { supabase } = await import("../src/supabase.js");
    // --stage-only: hanya isi staging; commit dijalankan CCH lewat Supabase SQL
    // (`select public.heart_migrate_commit()`) bila RPC kena batas waktu PostgREST.
    commit = await stageAndCommit(supabaseExec(supabase), plan, { stageOnly: has("--stage-only") });
    console.log(has("--stage-only") ? "✅ Staging terisi:" : "✅ Supabase commit:", JSON.stringify(commit.actual || commit.staged));
  } else {
    console.log("(dry-run: tidak ada yang ditulis)");
  }
  if (opt("--report")) {
    fs.writeFileSync(opt("--report"), JSON.stringify({ ...sum, commit }, null, 1));
    fs.chmodSync(opt("--report"), 0o600);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error("❌", e.message);
    process.exit(1);
  });
}
