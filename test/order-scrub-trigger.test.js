// B1 (17/12/2026): password Joki MLBB (dan login lain) di orders.custom_data TIDAK disimpan
// selamanya — trigger trg_scrub_order_sensitive_custom_data menggantinya dengan "•••" begitu
// order berakhir. Tes ini menjalankan migrasi asli (repo marketplace) di PGlite.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JOKI_DIR, jokiDbSkip } from "./helpers/joki-db-guard.js";

const MIG = "2026121701_scrub_order_sensitive_custom_data.sql";
const skip = await jokiDbSkip(MIG);

async function freshDb() {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(`
    create type public.order_status as enum ('pending_payment','paid','fulfilling','done','failed','expired','refunded','cancelled');
    create table public.orders (
      id serial primary key, game_slug text, status public.order_status not null default 'pending_payment', custom_data jsonb, notes text
    );`);
  const sql = fs.readFileSync(path.join(JOKI_DIR, "migrations", MIG), "utf8");
  await db.exec(sql);
  return { db, sql };
}
const cdOf = async (db, id) => (await db.query("select custom_data from public.orders where id = $1", [id])).rows[0].custom_data;
const LOGIN = { name: "Budi", login_method: "Moonton", login_email: "a@b.com", password: "rahasia123", hero_request: "Angela", preferred_role: "Roam" };

test("scrub: password tetap ada selama order berjalan (admin membutuhkannya)", { skip }, async () => {
  const { db } = await freshDb();
  await db.query("insert into public.orders (game_slug, custom_data) values ('joki-mlbb', $1)", [JSON.stringify(LOGIN)]);
  for (const st of ["paid", "fulfilling"]) {
    await db.query("update public.orders set status = $1 where id = 1", [st]);
    assert.equal((await cdOf(db, 1)).password, "rahasia123", st);
  }
  // Update tanpa perubahan status tidak menyentuh custom_data.
  await db.query("update public.orders set notes = 'x' where id = 1");
  assert.equal((await cdOf(db, 1)).password, "rahasia123");
});

test("scrub: setiap status akhir menghapus password, kunci lain utuh", { skip }, async () => {
  const { db } = await freshDb();
  let id = 0;
  for (const st of ["done", "cancelled", "refunded", "failed", "expired"]) {
    id++;
    await db.query("insert into public.orders (game_slug, status, custom_data) values ('joki-mlbb', 'paid', $1)", [JSON.stringify(LOGIN)]);
    await db.query("update public.orders set status = $1 where id = $2", [st, id]);
    const cd = await cdOf(db, id);
    assert.equal(cd.password, "•••", st);
    const { password: _p, ...rest } = cd;
    const { password: _q, ...want } = LOGIN;
    assert.deepEqual(rest, want, st);
    assert.doesNotMatch(JSON.stringify(cd), /rahasia123/, st);
  }
});

test("scrub: kunci rahasia lain (backup code, otp) ikut; kode hasil untuk pembeli tidak disentuh", { skip }, async () => {
  const { db } = await freshDb();
  const cd0 = { username: "u", Password: "P1", backup_code: "111 222", otp: "9", result_code: "ABCD-1234", result_type: "voucher_code", pln_token: "1234-5678" };
  await db.query("insert into public.orders (game_slug, status, custom_data) values ('roblox-login', 'paid', $1)", [JSON.stringify(cd0)]);
  await db.query("update public.orders set status = 'done' where id = 1");
  const cd = await cdOf(db, 1);
  assert.equal(cd.Password, "•••");
  assert.equal(cd.backup_code, "•••");
  assert.equal(cd.otp, "•••");
  assert.equal(cd.username, "u");
  assert.equal(cd.result_code, "ABCD-1234");
  assert.equal(cd.pln_token, "1234-5678");
});

test("scrub: migrasi idempoten (dijalankan dua kali, tetap satu trigger)", { skip }, async () => {
  const { db, sql } = await freshDb();
  await db.exec(sql);
  const n = (await db.query("select count(*)::int n from pg_trigger where tgname = 'trg_scrub_order_sensitive_custom_data'")).rows[0].n;
  assert.equal(n, 1);
});
