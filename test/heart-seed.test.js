// Seed pricelist Heart (marketplace supabase/migrations/2026121302_heart_products_seed.sql):
// sintaks valid, 27 paket, idempoten, supplier 'heart', event Close/jendela jual.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const DIR = process.env.HEART_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const SEED = path.join(DIR, "migrations/2026121302_heart_products_seed.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite || !fs.existsSync(SEED) ? "PGlite/seed tidak tersedia" : false;

const STUB = `
create table public.games (id uuid primary key default gen_random_uuid(), slug text unique);
create table public.products (
  id uuid primary key default gen_random_uuid(), game_id uuid not null references public.games(id),
  name text not null, category text, amount int, unit text, price_idr numeric not null, usd_price numeric,
  notes text, is_available boolean default true, event_start timestamptz, event_end timestamptz,
  sort_order int default 0, supplier text default 'manual', supplier_sku text
);
insert into public.games (slug) values ('heart-sky-service'), ('sky-via-gift');
`;

test("seed pricelist Heart: 27 paket, idempoten", { skip }, async () => {
  const db = new PGlite();
  await db.exec(STUB);
  const sql = fs.readFileSync(SEED, "utf8");
  await db.exec(sql);
  await db.exec(sql); // kedua kali tidak menambah baris
  const n = (await db.query("select count(*)::int c from products")).rows[0].c;
  assert.equal(n, 27);
  const byCat = Object.fromEntries((await db.query("select category, count(*)::int c from products group by 1")).rows.map((r) => [r.category, r.c]));
  assert.deepEqual(byCat, { instant: 3, special: 2, reguler: 20, event: 2 });
  assert.equal((await db.query("select count(*)::int c from products where supplier <> 'heart'")).rows[0].c, 0);
  const ev14 = (await db.query("select is_available, notes, event_end from products where supplier_sku='heart-event-14'")).rows[0];
  assert.equal(ev14.is_available, false);
  assert.equal(JSON.parse(ev14.notes).daily, 100);
  const r1200 = (await db.query("select notes, price_idr from products where supplier_sku='heart-reguler-1200'")).rows[0];
  assert.equal(JSON.parse(r1200.notes).daily, 50);
  assert.equal(Number(r1200.price_idr), 115000);
});
