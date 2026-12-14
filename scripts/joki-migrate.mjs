#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════
// Joki (Sky) Tahap A — migrasi data sistem lama → Supabase.
//
// Sumber snapshot:
//   --snapshot DIR    file JSON per tab (JOKI_ORDERS.json, JOKI_PROOF.json, …), array baris + header.
//                     Tab Settings TIDAK dibaca. (Tarik langsung lewat Apps Script = Tahap B.)
// Mode:
//   (default)         dry-run: transform + rekonsiliasi (order/status, Σ harga, Σ upah, Running,
//                     foto per order, finance, payroll per worker per bulan vs port fungsi lama).
//                     TIDAK menulis apa pun.
//   --pglite          dry-run penuh di Postgres lokal (PGlite): apply 2026121501–03, staging + commit,
//                     commit ulang (idempoten), sinkron inkremental di DB kedua (hasil harus sama),
//                     lalu cek payroll/slot DARI DB. Butuh JOKI_MIGRATION_DIR=<marketplace>/supabase
//                     (default ../skyra-marketplace/supabase).
//   --commit          tulis ke Supabase (service key) lewat SINKRON INKREMENTAL (jsky_sync_*): batch kecil,
//                     tiap RPC < 1 dtk → aman terhadap statement_timeout 8 dtk & lock_timeout role
//                     authenticator (PostgREST). Gagal di tengah → jalankan ulang: idempoten (hash per baris),
//                     baris yang sudah masuk tidak ditulis lagi; verifikasi akhir jsky_migrate_actual vs angka sumber.
//                     WAJIB env JOKI_MIGRATE_CONFIRM=YA dan keputusan owner dikonfirmasi (migrate-decisions).
//                     ★ Ini jalur LOAD PERTAMA PRODUKSI yang disarankan (sama dengan sinkron mode bayangan).
//   --commit --stage-only   alternatif: isi staging saja (insert per potongan), lalu CCH menjalankan
//                     `select public.jsky_migrate_commit();` di Supabase SQL Editor (koneksi postgres, tanpa
//                     batas 8 dtk). Satu transaksi; hanya untuk DB yang belum punya data terkait order lama.
//   --report FILE     simpan laporan JSON lengkap (berisi data pembeli → chmod 600, di luar repo).
// ═══════════════════════════════════════════════════════════
import fs from "node:fs";
import path from "node:path";
import * as M from "../src/joki/migrate.js";
import * as JL from "../src/joki/logic.js";
import * as LG from "../src/joki/legacy.js";
import { JOKI_DECISIONS } from "../src/joki/migrate-decisions.js";
import { findCredentialStrings } from "../src/joki/redact.js";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const has = (name) => args.includes(name);

export const TABS = ["JOKI_ORDERS", "Archive_JokiOrders", "JOKI_PROOF", "JokiFinance", "JokiWorkers", "WorkerRates", "PriceList", "PromoRules", "ResignAudit"];

export function loadSnapshotDir(dir) {
  const snap = {};
  for (const t of TABS) {
    const f = path.join(dir, `${t}.json`);
    if (fs.existsSync(f)) snap[t] = JSON.parse(fs.readFileSync(f, "utf8"));
  }
  for (const t of ["JOKI_ORDERS", "JOKI_PROOF", "JokiFinance", "JokiWorkers", "WorkerRates", "PriceList"]) if (!snap[t]) throw new Error(`snapshot: ${t}.json tidak ada di ${dir}`);
  return snap;
}

// ── PGlite ──
// Tabel web utama yang dirujuk migrasi Joki (bentuk minimal, kolom penting sama dengan prod 14/12).
export const PGLITE_STUB = `
create role anon; create role authenticated; create role service_role;
create schema auth;
create table auth.users (id uuid primary key, email text);
create type public.order_status as enum ('pending_payment','paid','fulfilling','done','failed','expired','refunded','cancelled');
create table public.games (id uuid primary key default gen_random_uuid(), slug text not null unique, name text not null, is_active boolean default true, external_url text);
insert into public.games (slug, name, external_url) values ('joki-sky', 'Joki Sky Service', 'https://situs-lama.example');
create table public.products (id uuid primary key default gen_random_uuid(), game_id uuid not null, name text not null, category text, amount int, unit text,
  price_idr numeric not null, cost_idr numeric, usd_price numeric, notes text, is_available boolean default true, event_start timestamptz, event_end timestamptz,
  sort_order int default 0, supplier text default 'manual', supplier_sku text, admin_hidden boolean not null default false,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  fulfill_mode text generated always as (case when supplier = 'uniplay' then 'auto' else 'manual' end) stored,
  unique (supplier, supplier_sku));
create table public.orders (id uuid primary key default gen_random_uuid(), order_code text not null unique, game_id uuid references public.games(id) on delete set null,
  game_slug text not null, game_name text not null, product_id uuid references public.products(id) on delete set null, product_name text not null,
  product_price_idr numeric not null, supplier text not null default 'manual', supplier_sku text, phone text, custom_data jsonb default '{}', notes text,
  voucher_code text, voucher_discount_idr numeric default 0, subtotal_idr numeric not null, total_idr numeric not null,
  payment_method text not null default 'midtrans', payment_channel text, fulfill_attempts int default 0, fulfill_log jsonb default '[]',
  status public.order_status not null default 'pending_payment', created_at timestamptz default now(), paid_at timestamptz, fulfilling_at timestamptz,
  fulfilled_at timestamptz, expires_at timestamptz default now() + interval '24 hours', updated_at timestamptz default now(),
  qty int not null default 1 check (qty > 0 and qty <= 100), email text, user_id uuid references auth.users(id) on delete set null, payment_meta jsonb,
  admin_fee_idr numeric default 0, refunded_at timestamptz, refund_mode text check (refund_mode is null or refund_mode in ('wallet','manual')),
  refunded_by text, tg_paid_notified_at timestamptz, tg_pending_notified_at timestamptz, tg_message_id bigint, order_source text not null default 'web',
  constraint orders_contact_required check (order_source = 'manual' or (phone is not null and length(trim(phone)) > 0) or (email is not null and length(trim(email)) > 0)));
-- trigger prod (dibaca 14/12): updated_at diisi now() tiap UPDATE (nilai legacy updated_at tidak dibandingkan);
-- scrub custom_data sensitif saat status berubah ke status akhir.
create function public.update_orders_updated_at() returns trigger language plpgsql as $t$ begin new.updated_at = now(); return new; end $t$;
create trigger orders_updated_at before update on public.orders for each row execute function public.update_orders_updated_at();
create function public.scrub_order_sensitive_custom_data() returns trigger language plpgsql as $t$
declare k text; cleaned jsonb;
begin
  if new.status is distinct from old.status and new.status in ('done','cancelled','refunded','failed','expired')
     and new.custom_data is not null and jsonb_typeof(new.custom_data) = 'object' then
    cleaned := new.custom_data;
    for k in select jsonb_object_keys(cleaned) loop
      if k ~* 'pass(word)?|pwd|sandi|rahasia|backup|otp|2fa' then cleaned := jsonb_set(cleaned, array[k], to_jsonb('•••'::text)); end if;
    end loop;
    new.custom_data := cleaned;
  end if;
  return new;
end $t$;
create trigger trg_scrub_order_sensitive_custom_data before update of status on public.orders for each row execute function public.scrub_order_sensitive_custom_data();
create table public.user_roles (user_id uuid primary key references auth.users(id) on delete cascade, role text not null);
-- tabel prod lain yang ber-FK ke orders (information_schema 14/12)
create table public.reviews (id bigserial primary key, order_id uuid references public.orders(id) on delete cascade, rating int);
create table public.order_cost_ledger (id bigserial primary key, order_id uuid references public.orders(id) on delete cascade, cost numeric);
create table public.wallet_tx (id bigserial primary key, related_order_id uuid references public.orders(id) on delete set null, amount numeric);
create table public.vouchers_claimed (id bigserial primary key, used_order_id uuid references public.orders(id) on delete set null);
create table public.admin_audit_log (id uuid primary key default gen_random_uuid(), admin_user_id uuid, admin_label text not null, source text not null,
  action text not null, order_id uuid references public.orders(id) on delete set null, before jsonb, after jsonb, created_at timestamptz not null default now());
`;
export const JOKI_MIGRATIONS = ["2026121501_jsky_core.sql", "2026121502_jsky_data_migration.sql", "2026121503_jsky_sync_incremental.sql"];

export function migrationDir() {
  return process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
}
export async function pgliteDb(migDir = migrationDir()) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(PGLITE_STUB);
  for (const f of JOKI_MIGRATIONS) await db.exec(fs.readFileSync(path.join(migDir, "migrations", f), "utf8"));
  return db;
}
/** Adapter gaya supabase-js ({data, error}) di atas PGlite: rpc(fn, args) + stage(). */
export function pgliteExec(db) {
  return {
    async rpc(fn, a = {}) {
      try {
        const keys = Object.keys(a);
        const vals = keys.map((k) => (a[k] && typeof a[k] === "object" ? JSON.stringify(a[k]) : a[k]));
        const r = await db.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`, vals);
        return { data: r.rows[0]?.r ?? null, error: null };
      } catch (e) {
        return { data: null, error: { message: e.message } };
      }
    },
    async stage(kind, seq, rows) {
      await db.query(`insert into public.jsky_migration_stage (kind, seq, payload) values ($1,$2,$3::jsonb)`, [kind, seq, JSON.stringify(rows)]);
    },
  };
}
function supabaseExec(supabase) {
  return {
    rpc: (fn, a = {}) => supabase.rpc(fn, a),
    async stage(kind, seq, rows) {
      const { error } = await supabase.from("jsky_migration_stage").insert({ kind, seq, payload: rows });
      if (error) throw new Error(`stage ${kind}#${seq}: ${error.message}`);
    },
  };
}

export async function stageAndCommit(exec, plan, { stageOnly = false, quiet = false } = {}) {
  const payload = M.stagePayload(plan);
  const r0 = await exec.rpc("jsky_migrate_reset_stage");
  if (r0.error) throw new Error(`reset stage: ${r0.error.message}`);
  for (const [kind, rows] of Object.entries(payload)) {
    if (["rates", "promo_rules", "products"].includes(kind)) continue; // konfigurasi lewat jsky_sync_replace
    const chunks = M.chunk(rows, kind === "proofs" ? 500 : 200);
    for (let i = 0; i < chunks.length; i++) await exec.stage(kind, i, chunks[i]);
  }
  if (stageOnly) return { ok: true, staged: Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, v.length])) };
  const { data, error } = await exec.rpc("jsky_migrate_commit", { p_quiet: quiet });
  if (error) throw new Error(`commit: ${error.message}`);
  return data;
}

/** Data model-baru dibaca DARI DB (untuk payroll/slot pasca-migrasi). */
export async function dbModel(db) {
  const q = async (sql) => (await db.query(sql)).rows;
  const orders = await q(`select j.order_id, j.legacy_record_id, j.product_label, j.promo_gifts, j.worker_cost_snap::float8 worker_cost_snap, j.rush_bonus_idr,
      j.complaint, j.refund_meta, j.legacy_raw, w.name worker_name, sw.name split_worker_name, o.created_at, (o.paid_at is not null) paid
    from public.jsky_orders j join public.orders o on o.id = j.order_id
    left join public.jsky_workers w on w.id = j.worker_id left join public.jsky_workers sw on sw.id = j.split_worker_id order by j.legacy_record_id`);
  const proofs = await q(`select p.order_id, w.name worker_name, p.service, p.day, p.legacy_day, p.is_bonus, p.legacy_url, p.storage_path, p.deleted_at
    from public.jsky_proofs p join public.jsky_workers w on w.id = p.worker_id order by p.legacy_row nulls last, p.id`);
  const finance = await q(`select w.name worker_name, f.happened_at, f.kind, f.amount_idr::float8 amount_idr from public.jsky_finance f join public.jsky_workers w on w.id = f.worker_id order by f.legacy_key`);
  const rates = Object.fromEntries((await q(`select service, rate_idr from public.jsky_rates`)).map((r) => [r.service, r.rate_idr]));
  const other = (await q(`select p.name from public.products p join public.games g on g.id = p.game_id where g.slug = 'joki-sky' and p.supplier = 'joki-sky' and p.category = 'other' order by p.sort_order`)).map((r) => r.name);
  const iso = (d) => (d instanceof Date ? d.toISOString() : d);
  return {
    orders: orders.map((o) => ({ ...o, created_at: iso(o.created_at) })),
    proofs,
    finance: finance.map((f) => ({ ...f, happened_at: iso(f.happened_at) })),
    rates,
    others: JL.otherServiceNames(other),
    workers: (await q(`select name, status from public.jsky_workers order by sort_order`)).map((w) => w.name),
  };
}

/** Cek pasca-migrasi di DB lokal: payroll & slot dari DB = fungsi lama atas snapshot, dll. */
export async function postChecks(db, snap, plan) {
  const q = async (sql) => (await db.query(sql)).rows;
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
  const model = await dbModel(db);
  const pay = M.payrollCompare(snap, model, model.workers);
  add("payroll DB per worker×bulan = getPayrollMonthlyJoki lama (semua kolom)", pay.diffs.length === 0, `${Object.values(pay.legacy).reduce((a, x) => a + x.length, 0)} worker-bulan, selisih ${pay.diffs.length}`);
  const slots = M.slotsCompare(snap, model);
  add("slot foto per order dari DB = getSlotsForOrder lama", slots.mismatch.length === 0, `${slots.orders} order, beda ${slots.mismatch.length}`);
  const run = await q(`select j.legacy_record_id, w.name, w.status from public.jsky_orders j left join public.jsky_workers w on w.id = j.worker_id where j.queue_status = 'running'`);
  add("order Running punya worker aktif", run.length === plan.expected.running && run.every((r) => r.status === "active"), `${run.length} berjalan; tanpa worker aktif: ${run.filter((r) => r.status !== "active").map((r) => r.legacy_record_id).join(",") || "-"}`);
  const risky = await q(`select count(*)::int n from public.orders where supplier = 'joki-sky' and status in ('paid','pending_payment')`);
  add("tidak ada order lama berstatus paid/pending (poller & expirer tidak menyentuh)", risky[0].n === 0, `${risky[0].n}`);
  const codes = await q(`select count(*)::int n, count(distinct order_code)::int d from public.orders where order_code like 'JKS-%'`);
  add("kode order JKS- unik", codes[0].n === codes[0].d && codes[0].n === plan.orders.length, codes[0]);
  const cred = await q(`select count(*)::int n from public.jsky_orders where coalesce(legacy_raw->'values'->>'Credentials','') not in ('','[dibuang]')
     or legacy_raw::text ~* '"(pass(word)?|pwd|sandi)"'`);
  const cd = await q(`select count(*)::int n from public.orders o where o.supplier = 'joki-sky'
     and exists (select 1 from jsonb_object_keys(o.custom_data) k where k ~* '(pass(word)?|pwd|sandi|email|credential|login_id|account)')`);
  const ct = await q(`select count(*)::int n from public.jsky_credentials`);
  add("tidak ada kredensial tersimpan (legacy_raw/custom_data/jsky_credentials)", cred[0].n === 0 && cd[0].n === 0 && ct[0].n === 0, { legacy_raw: cred[0].n, custom_data: cd[0].n, jsky_credentials: ct[0].n });
  // Pola kredensial (email + password, "pw: …", "user/pass") di SEMUA teks bebas yang tersimpan → gagal keras.
  const textRows = [
    ...(await q(`select 'orders:' || order_code ref, jsonb_build_object('custom_data', custom_data, 'notes', notes, 'product_name', product_name, 'payment_meta', payment_meta) v from public.orders where supplier = 'joki-sky'`)),
    ...(await q(`select 'jsky_orders:' || coalesce(legacy_record_id, order_id::text) ref, jsonb_build_object('customer_note', customer_note, 'worker_note', worker_note, 'feedback', feedback,
        'customer_name', customer_name, 'contact', contact, 'refund_meta', refund_meta, 'items', items, 'promo_gifts', promo_gifts, 'legacy_raw', legacy_raw) v from public.jsky_orders`)),
    ...(await q(`select 'jsky_proofs:' || coalesce(legacy_key, id::text) ref, jsonb_build_object('notes', notes, 'service', service, 'legacy_day', legacy_day) v from public.jsky_proofs`)),
    ...(await q(`select 'jsky_finance:' || coalesce(legacy_key, id::text) ref, jsonb_build_object('note', note) v from public.jsky_finance`)),
  ];
  const leaks = textRows.flatMap((r) => findCredentialStrings(r.v).map((p) => `${r.ref}.${p}`));
  add("tidak ada pola kredensial di teks bebas (Notes/feedback/catatan worker/finance/legacy_raw)", leaks.length === 0, leaks.length ? `${leaks.length} kolom: ${leaks.slice(0, 5).join(", ")}` : "0");
  const prod = await q(`select count(*)::int n, count(*) filter (where is_available)::int avail, count(*) filter (where fulfill_mode='manual')::int manual from public.products where supplier = 'joki-sky'`);
  add("products joki-sky: 22 layanan, semua is_available=false", prod[0].n === 22 && prod[0].avail === 0, prod[0]);
  const linked = await q(`select count(*) filter (where product_id is not null)::int linked, count(*)::int n from public.orders where supplier = 'joki-sky'`);
  add("order 1 layanan tertaut product_id", true, `${linked[0].linked}/${linked[0].n} order tertaut (sisanya multi-layanan / qty>1 → product_id kosong, items di jsky_orders)`);
  const rls = await q(`select relname from pg_class where relname like 'jsky\\_%' and relkind = 'r' and not relrowsecurity`);
  const acl = await q(`select c.relname from pg_class c where c.relname like 'jsky\\_%' and c.relkind = 'r'
      and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('authenticated', c.oid, 'select'))`);
  add("RLS on & anon/authenticated tanpa akses di semua tabel jsky_*", rls.length === 0 && acl.length === 0, { rls_off: rls.map((r) => r.relname), granted: acl.map((r) => r.relname) });
  return { checks, payroll: pay, slots };
}

function summarize(snap, plan) {
  const v = M.verify(snap, plan);
  const payTable = [];
  for (const [w, months] of Object.entries(v.payroll.legacy)) {
    const neu = Object.fromEntries(v.payroll.new[w].map((m) => [m.monthKey, m]));
    for (const m of months) payTable.push({ worker: w, bulan: m.monthKey, order: m.delCount, upah_lama: m.delivery, upah_baru: neu[m.monthKey]?.delivery ?? 0, bonus: m.bonus, potongan: m.deduction, total_lama: m.total, total_baru: neu[m.monthKey]?.total ?? 0, dibayar: m.paid, selisih: (neu[m.monthKey]?.total ?? 0) - m.total });
  }
  payTable.sort((a, b) => (a.bulan + a.worker < b.bulan + b.worker ? -1 : 1));
  return { ...v, payTable };
}

async function main() {
  const dir = opt("--snapshot") || process.env.JOKI_SNAPSHOT_DIR;
  if (!dir) throw new Error("pakai --snapshot DIR (atau env JOKI_SNAPSHOT_DIR)");
  const snap = loadSnapshotDir(dir);
  const plan = M.buildMigration(snap, { decisions: JOKI_DECISIONS });
  const sum = summarize(snap, plan);
  const { planFromSnapshot, incrementalSync } = await import("../src/joki/shadow.js");
  console.log("── Rekonsiliasi sheet → rencana ──");
  console.table(sum.reconcile.map((r) => ({ ...r, want: typeof r.want === "object" ? JSON.stringify(r.want) : r.want, got: typeof r.got === "object" ? JSON.stringify(r.got) : r.got })));
  console.log("── Payroll per worker per bulan: getPayrollMonthlyJoki lama vs hitung ulang data baru ──");
  console.table(sum.payTable);
  console.log(`Payroll: ${sum.payroll.diffs.length} selisih (semua kolom: ${JL.PAYROLL_FIELDS.join(", ")})`);
  console.log(`Slot foto: ${sum.slots.orders} order dibandingkan, beda ${sum.slots.mismatch.length}`);
  const f = plan.flags;
  console.log("── Catatan data ──");
  console.log({ items_tidak_cocok_pricelist: f.unmatched_items.length, harga_beda_pricelist_sekarang: f.price_mismatch.length, friend_code_dimask_snapshot: f.masked_friend_codes, kredensial_dibuang: f.credentials_dropped, running_lebih_45_hari: f.stale_running.length, foto_data_uri: f.data_uri_proofs.length, teks_kredensial_diredaksi: f.redacted_credentials.map((x) => `${x.ref}:${x.field}`), baris_bukan_foto: f.non_photo_rows, slot_duplikat: f.dup_slots.length, slot_nama_layanan_lama: f.legacy_service_slots, bukti_yatim_dilewati: f.skipped_orphan_proofs.map((x) => `${x.record}(${x.rows.length})`) });
  console.log(`Peringatan: ${plan.warnings.length}`);
  plan.warnings.slice(0, 30).forEach((w) => console.log("  •", w));
  if (!sum.ok) {
    console.error("❌ Rekonsiliasi TIDAK cocok — berhenti, tidak ada yang ditulis.");
    process.exitCode = 2;
    return;
  }
  let commit = null;
  if (has("--pglite")) {
    const db = await pgliteDb();
    const ex = pgliteExec(db);
    const t0 = Date.now();
    commit = await stageAndCommit(ex, plan);
    const again = await stageAndCommit(ex, plan);
    console.log(`── PGlite commit (${Date.now() - t0} ms) ──`, JSON.stringify(commit.actual));
    console.log("── PGlite commit ulang (idempoten) ── sama:", JSON.stringify(again.actual) === JSON.stringify(commit.actual));
    const db2 = await pgliteDb();
    const vplan = planFromSnapshot(snap, { decisions: JOKI_DECISIONS });
    const s1 = await incrementalSync(pgliteExec(db2), vplan);
    const s2 = await incrementalSync(pgliteExec(db2), vplan);
    console.log(`── PGlite sinkron inkremental ── actual sama dengan commit: ${JSON.stringify(s1.actual) === JSON.stringify(commit.actual)}; RPC ${s1.stats.rpc}; sinkron ke-2 tulis ${s2.writes}`);
    commit.post = await postChecks(db, snap, plan);
    const post2 = await postChecks(db2, snap, plan);
    console.log("── Cek pasca-migrasi (PGlite, dibaca dari DB) ──");
    console.table(commit.post.checks);
    if (commit.post.checks.some((c) => !c.ok) || post2.checks.some((c) => !c.ok) || JSON.stringify(s1.actual) !== JSON.stringify(commit.actual) || s2.writes !== 0) process.exitCode = 3;
    commit.sync = { actual_equal: JSON.stringify(s1.actual) === JSON.stringify(commit.actual), rpc: s1.stats.rpc, second_writes: s2.writes, post_ok: post2.checks.every((c) => c.ok) };
    commit.post = { checks: commit.post.checks, payroll_diffs: commit.post.payroll.diffs, slot_mismatch: commit.post.slots.mismatch.length };
  } else if (has("--commit")) {
    if (process.env.JOKI_MIGRATE_CONFIRM !== "YA") throw new Error("set JOKI_MIGRATE_CONFIRM=YA untuk menulis ke Supabase");
    if (!JOKI_DECISIONS.confirmedAt) throw new Error("keputusan owner (src/joki/migrate-decisions.js) belum dikonfirmasi — commit ditolak");
    const { supabase } = await import("../src/supabase.js");
    if (has("--stage-only")) {
      commit = await stageAndCommit(supabaseExec(supabase), plan, { stageOnly: true });
      console.log("✅ Staging terisi — lanjutkan di SQL Editor: select public.jsky_migrate_commit();", JSON.stringify(commit.staged));
    } else {
      commit = await incrementalSync(supabase, planFromSnapshot(snap, { decisions: JOKI_DECISIONS }));
      console.log(`✅ Supabase (inkremental): ${commit.writes} baris ditulis, ${commit.stats.rpc} RPC${commit.retried ? " (diulang sekali)" : ""}`, JSON.stringify(commit.actual));
    }
  } else {
    console.log("(dry-run: tidak ada yang ditulis)");
  }
  if (opt("--report")) {
    const rep = { reconcile: sum.reconcile, payroll: sum.payTable, payroll_diffs: sum.payroll.diffs, slots_mismatch: sum.slots.mismatch, expected: plan.expected, flags: plan.flags, warnings: plan.warnings, commit };
    fs.writeFileSync(opt("--report"), JSON.stringify(rep, null, 1));
    fs.chmodSync(opt("--report"), 0o600);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error("❌", e.message);
    process.exit(1);
  });
}
export const _test = { LG };
