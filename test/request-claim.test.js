// Audit panel 16/12/2026 — idempotensi aksi uang panel (request_id → admin_request_claims).
// DB nyata = PGlite + migrasi 2026121602 (web supabase/migrations). Data SINTETIS.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121602_admin_request_claims.sql");
const RB = path.join(DIR, "rollback/2026121602_admin_request_claims_rollback.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const missing = !PGlite ? "PGlite tidak terpasang (npm ci)" : !fs.existsSync(MIG) ? `migrasi 2026121602 tidak ada di ${DIR}` : null;
if (missing) test("tes idempotensi panel butuh PGlite + migrasi", () => assert.fail(missing));
const skip = missing || false;

mock.module("../src/supabase.js", { namedExports: { supabase: {} } });
mock.module("../src/sheet-sync.js", { namedExports: { pullPricelist: async () => ({}), fetchGifters: async () => ({}) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 0 } });
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async () => ({}) } });
mock.module("../src/owner-report.js", { namedExports: { fetchOwnerReport: async () => ({}), isOwner: async () => false, addExpense: async () => ({}) } });
const { handleOps } = await import("../src/admin-ops.js");
const RC = await import("../src/request-claim.js");

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const actor = { user_id: U(1), label: "owner@mail" };

// Dompet palsu: apply_wallet_tx menambah saldo di memori; rpcError = galat sekali pakai.
async function setup({ migrate = true } = {}) {
  const pg = new PGlite();
  await pg.exec(`create role anon; create role authenticated;
    create table public.admin_audit_log (id bigserial primary key, admin_user_id uuid, admin_label text, source text, action text, order_id uuid, before jsonb, after jsonb, created_at timestamptz default now());
    create table public.wallets (user_id text primary key, balance_idr integer);`);
  if (migrate) await pg.exec(fs.readFileSync(MIG, "utf8"));
  const { pgSupabase } = await import("./helpers/pg-supabase.js");
  const db = pgSupabase(pg);
  const state = { balance: 0, calls: 0, rpcError: null };
  db.auth = { admin: { listUsers: async ({ page }) => ({ data: { users: page === 1 ? [{ id: "u-1", email: "buyer@mail.com" }] : [] }, error: null }) } };
  db.rpc = async (_fn, args) => {
    state.calls++;
    if (state.rpcError) {
      const e = state.rpcError;
      state.rpcError = null;
      return { data: null, error: e };
    }
    state.balance += args.p_amount_idr;
    return { data: { balance: state.balance }, error: null };
  };
  return { pg, db, state };
}
const adjust = (db, extra = {}) => handleOps("ops_wallet_adjust", { email: "buyer@mail.com", mode: "add", amount: 5000, note: "kompensasi", ...extra }, actor, { supabase: db });

test("wallet adjust: request_id sama → saldo berubah sekali, jawaban kedua = hasil pertama", { skip }, async () => {
  const { pg, db, state } = await setup();
  const rid = U(100);
  const a = await adjust(db, { request_id: rid });
  const b = await adjust(db, { request_id: rid.toUpperCase() });
  assert.equal(a.ok, true, a.message);
  assert.equal(b.ok, true, b.message);
  assert.equal(state.calls, 1);
  assert.equal(state.balance, 5000);
  assert.match(b.message, /Sudah diproses sebelumnya/);
  assert.equal(b.data.balance, 5000);
  assert.equal(b.data.duplicate, true);
  assert.equal(Number((await pg.query("select count(*)::int n from public.admin_audit_log where action='wallet_adjust'")).rows[0].n), 1);
  // Dua permintaan bersamaan dengan id sama: hanya satu yang menyentuh dompet.
  const rid2 = U(101);
  const both = await Promise.all([adjust(db, { request_id: rid2 }), adjust(db, { request_id: rid2 })]);
  assert.equal(state.calls, 2);
  assert.equal(state.balance, 10000);
  assert.equal(both.filter((r) => r.ok && !r.data?.duplicate).length, 1);
  // Dialog baru (id baru) = penyesuaian baru.
  assert.equal((await adjust(db, { request_id: U(102) })).ok, true);
  assert.equal(state.balance, 15000);
});

test("wallet adjust: id sama + isi sama → pesan menyebut apa yang tersimpan; id sama + isi BEDA → ditolak jelas, saldo tidak berubah", { skip }, async () => {
  const { pg, db, state } = await setup();
  const rid = U(400);
  const a = await adjust(db, { request_id: rid });
  assert.equal(a.ok, true, a.message);
  // Ulang persis (spasi/kapital email tidak dihitung beda) → jawaban = yang tersimpan pertama kali.
  const same = await adjust(db, { request_id: rid, email: " Buyer@Mail.com ", amount: "5000" });
  assert.equal(same.ok, true, same.message);
  assert.equal(same.message, `${RC.DUP_PREFIX} ${RC.DUP_SAVED_LABEL} ${a.message}`);
  assert.match(same.message, /\+Rp5\.000 untuk buyer@mail\.com/);
  // Nominal / alasan / arah diubah tapi id sama (panel lama): TIDAK dijalankan dan tidak mengaku sukses.
  for (const extra of [{ amount: 7000 }, { note: "alasan lain" }, { mode: "sub" }]) {
    const ch = await adjust(db, { request_id: rid, ...extra });
    assert.equal(ch.ok, false, JSON.stringify(extra));
    assert.equal(ch.status, 409);
    assert.equal(ch.message, RC.dupChangedMsg(a.message));
    assert.match(ch.message, /TIDAK disimpan/);
    assert.match(ch.message, /\+Rp5\.000 untuk buyer@mail\.com/);
    assert.equal(ch.data.changed, true);
  }
  assert.equal(state.calls, 1);
  assert.equal(state.balance, 5000);
  // Sidik isi tersimpan di dalam result jsonb (tanpa kolom baru); klaim tetap satu baris.
  const row = (await pg.query("select result from public.admin_request_claims where request_id = $1", [rid])).rows[0];
  assert.equal(row.result.fp, RC.fingerprint({ note: "kompensasi", amount: 5000, mode: "add", email: "buyer@mail.com" }));
  // Klaim lama tanpa sidik (dibuat versi sebelumnya) → dijawab seperti dulu, tidak ditolak.
  await pg.query("update public.admin_request_claims set result = result - 'fp' where request_id = $1", [rid]);
  const old = await adjust(db, { request_id: rid, amount: 7000 });
  assert.equal(old.ok, true, old.message);
  assert.equal(old.data.duplicate, true);
  assert.equal(state.calls, 1);
  // Isian baru dengan id baru (panel baru) = penyesuaian baru.
  assert.equal((await adjust(db, { request_id: U(401), amount: 7000 })).ok, true);
  assert.equal(state.balance, 12000);
});

test("fingerprint: urutan kunci & spasi tidak berpengaruh; nilai beda → sidik beda; tanpa isi → null", () => {
  assert.equal(RC.fingerprint({ a: 1, b: " x " }), RC.fingerprint({ b: "x", a: "1" }));
  assert.notEqual(RC.fingerprint({ a: 1 }), RC.fingerprint({ a: 2 }));
  assert.equal(RC.fingerprint({ a: null }), RC.fingerprint({ a: undefined }));
  assert.equal(RC.fingerprint(null), null);
  assert.match(RC.fingerprint({}), /^[0-9a-f]{32}$/);
});

test("wallet adjust: request_id bukan UUID → 400; tanpa request_id (panel lama) tetap jalan", { skip }, async () => {
  const { db, state } = await setup();
  const bad = await adjust(db, { request_id: "abc" });
  assert.equal(bad.status, 400);
  assert.equal(state.calls, 0);
  assert.equal((await adjust(db)).ok, true);
  assert.equal((await adjust(db)).ok, true);
  assert.equal(state.calls, 2);
});

test("wallet adjust: tabel klaim belum ada (migrasi belum di-apply) → tetap jalan tanpa pengaman", { skip }, async () => {
  const { db, state } = await setup({ migrate: false });
  const rid = U(200);
  assert.equal((await adjust(db, { request_id: rid })).ok, true);
  assert.equal((await adjust(db, { request_id: rid })).ok, true);
  assert.equal(state.calls, 2);
});

test("wallet adjust: DB menolak (ada kode) → klaim dilepas & bisa diulang; putus jaringan → klaim ditahan (409)", { skip }, async () => {
  const { pg, db, state } = await setup();
  const rid = U(300);
  state.rpcError = { message: "insufficient balance", code: "P0001" };
  assert.equal((await adjust(db, { request_id: rid })).ok, false);
  assert.equal(Number((await pg.query("select count(*)::int n from public.admin_request_claims")).rows[0].n), 0);
  const again = await adjust(db, { request_id: rid });
  assert.equal(again.ok, true, again.message);
  assert.equal(state.balance, 5000);
  // Hasil tidak pasti: tidak boleh dijalankan lagi dengan id yang sama.
  const rid2 = U(301);
  state.rpcError = { message: "TypeError: fetch failed" };
  const lost = await adjust(db, { request_id: rid2 });
  assert.equal(lost.ok, false);
  assert.equal("uncertain" in lost, false);
  const retry = await adjust(db, { request_id: rid2 });
  assert.equal(retry.status, 409);
  assert.equal(retry.message, RC.DUP_UNKNOWN_MSG);
  assert.equal(state.calls, 3);
  assert.equal(state.balance, 5000);
});

test("migrasi 2026121602: idempoten, tertutup untuk anon/authenticated, rollback bersih", { skip }, async () => {
  const { pg } = await setup();
  await pg.exec(fs.readFileSync(MIG, "utf8"));
  const rls = (await pg.query("select relrowsecurity from pg_class where relname='admin_request_claims'")).rows[0];
  assert.equal(rls.relrowsecurity, true);
  const grants = (await pg.query("select count(*)::int n from information_schema.role_table_grants where table_name='admin_request_claims' and grantee in ('anon','authenticated')")).rows[0];
  assert.equal(Number(grants.n), 0);
  await pg.exec(fs.readFileSync(RB, "utf8"));
  assert.equal((await pg.query("select to_regclass('public.admin_request_claims') as t")).rows[0].t, null);
});
