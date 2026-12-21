// Keranjang (cart) Tahap 1 — helper murni, pencocokan QRIS GoPay, email, dan migrasi SQL
// 2026121910 (trigger serempak + cart_pay_wallet) di Postgres lokal (PGlite, in-memory).
//   JOKI_MIGRATION_DIR=/path/skyra-marketplace/supabase npm test   (default ../skyra-marketplace/supabase)
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import * as C from "../src/cart.js";

// manual-order.js mengimpor klien DB; tes ini tidak memakainya.
mock.module("../src/supabase.js", { namedExports: { supabase: {} } });
const { splitByWeight: manualSplit } = await import("../src/manual-order.js");
import { storeAbsorbedFeeIdr, receivedIdr } from "../src/money.js";
import { makeGopayNotifyHandler, _resetGuardsForTest } from "../src/gopay-notify.js";
import { buildEmail } from "../src/buyer-email.js";

const sum = (a) => a.reduce((x, y) => x + y, 0);
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

test("splitByWeight sama persis dengan form multi-item admin (manual-order.js)", () => {
  const rand = rng(4);
  for (let k = 0; k < 1500; k++) {
    const w = Array.from({ length: 1 + Math.floor(rand() * 20) }, () => 1 + Math.floor(rand() * 900_000));
    const total = Math.floor(rand() * 9_000_000);
    assert.deepEqual(C.splitByWeight(total, w), manualSplit(total, w));
    assert.equal(sum(C.splitByWeight(total, w)), total);
  }
});

test("kunci voucher: keranjang memakai cart_id, order tunggal id sendiri; bagian diskon 0 tetap dihitung untuk keranjang", () => {
  assert.equal(C.voucherClaimKey({ id: "a" }), "a");
  assert.equal(C.voucherClaimKey({ id: "b", cart_id: "a" }), "a");
  assert.equal(C.hasVoucherClaim({ voucher_code: "X", voucher_discount_idr: 0 }), false); // voucher VIP lama
  assert.equal(C.hasVoucherClaim({ voucher_code: "X", voucher_discount_idr: 500 }), true);
  assert.equal(C.hasVoucherClaim({ voucher_code: "X", voucher_discount_idr: 0, cart_id: "a" }), true);
  assert.equal(C.hasVoucherClaim({ voucher_code: null, cart_id: "a" }), false);
});

test("fee QRIS keranjang: dihitung SEKALI dari total keranjang, dibagi tepat ke tiap baris", () => {
  const fee = (t) => storeAbsorbedFeeIdr({ payment_method: "qris_gopay", total_idr: t });
  // 3 × Rp50.000 = Rp150.000 → 0,7% = Rp1.050 (bukan 0 seperti bila dihitung per baris ≤ Rp100rb)
  const rows = [{ id: "a", cart_index: 1, total_idr: 50000 }, { id: "c", cart_index: 3, total_idr: 50000 }, { id: "b", cart_index: 2, total_idr: 50000 }];
  const shares = C.cartFeeShares(rows, fee);
  assert.equal(sum([...shares.values()]), 1050);
  assert.deepEqual([shares.get("a"), shares.get("b"), shares.get("c")], [350, 350, 350]);
  // keranjang ≤ Rp100.000 → tanpa fee
  assert.equal(sum([...C.cartFeeShares([{ id: "a", cart_index: 1, total_idr: 40000 }, { id: "b", cart_index: 2, total_idr: 60000 }], fee).values()]), 0);
  const rand = rng(8);
  for (let k = 0; k < 500; k++) {
    const list = Array.from({ length: 1 + Math.floor(rand() * 20) }, (_, i) => ({ id: `r${i}`, cart_index: i + 1, total_idr: 1000 + Math.floor(rand() * 400_000) }));
    const total = sum(list.map((r) => r.total_idr));
    assert.equal(sum([...C.cartFeeShares(list, fee).values()]), fee(total));
  }
  // DITERIMA baris keranjang memakai bagian fee yang dioper; tanpa itu: tier dari total keranjang
  const line = { payment_method: "qris_gopay", total_idr: 50000, cart_id: "a", cart_total_idr: 150000 };
  assert.equal(receivedIdr(line, {}, { storeFeeIdr: 350 }), 49650);
  assert.equal(storeAbsorbedFeeIdr(line), 350);
  assert.equal(storeAbsorbedFeeIdr({ payment_method: "qris_gopay", total_idr: 50000 }), 0); // order tunggal tidak berubah
  assert.equal(storeAbsorbedFeeIdr({ payment_method: "qris_gopay", total_idr: 150000 }), 1050);
});

test("cek kolom cart: 'missing' hanya bila DB menjawab tegas kolom tidak ada; gagal baca = 'unknown' (tidak di-cache, melempar)", async () => {
  let calls = 0;
  const mk = (error, thrown) => ({ from: () => ({ select: () => ({ limit: async () => { calls++; if (thrown) throw new Error("fetch failed"); return { data: [], error }; } }) }) });
  const missing = mk({ code: "42703", message: "column orders.cart_id does not exist" });
  assert.equal(await C.cartSchemaState(missing, 1000), "missing");
  assert.equal(await C.cartColumnsReady(missing, 2000), false);
  assert.equal(calls, 1); // di-cache 5 menit
  assert.equal(await C.cartColumnsReady(missing, 1000 + 5 * 60 * 1000 + 1), false);
  assert.equal(calls, 2);
  const ready = mk(null);
  assert.equal(await C.cartColumnsReady(ready), true);
  assert.equal(await C.cartColumnsReady(ready), true);
  assert.equal(calls, 3);
  // gagal baca (error lain / fetch melempar) → "unknown": tidak pernah dianggap "belum ada kolom"
  for (const db of [mk({ code: "XX000", message: "db down" }), mk({ code: "PGRST301", message: "JWT expired" }), mk(null, true), mk({ message: "upstream timeout" })]) {
    assert.equal(await C.cartSchemaState(db), "unknown");
    await assert.rejects(C.cartColumnsReady(db), /cek kolom cart gagal/);
  }
  assert.equal(calls, 11); // tidak di-cache
  assert.equal(await C.cartSchemaState(null), "unknown");
});

test("tanda VPS siap (settings.cart_vps_ready): hanya ditulis bila kolom cart ada; isi versi + waktu", async () => {
  const writes = [];
  const mk = (probeError) => ({
    from: (t) =>
      t === "settings"
        ? { upsert: async (row, opts) => { writes.push([row, opts]); return { error: null }; } }
        : { select: () => ({ limit: async () => ({ data: [], error: probeError }) }) },
  });
  const now = Date.parse("2026-12-19T10:00:00Z");
  assert.deepEqual(await C.writeCartVpsReady(mk({ code: "42703", message: "column orders.cart_id does not exist" }), now), { written: false, reason: "missing" });
  assert.deepEqual(await C.writeCartVpsReady(mk({ code: "XX000", message: "db down" }), now), { written: false, reason: "unknown" });
  assert.equal(writes.length, 0);
  assert.deepEqual(await C.writeCartVpsReady(mk(null), now), { written: true });
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0].key, "cart_vps_ready");
  assert.deepEqual(JSON.parse(writes[0][0].value), { v: 1, at: "2026-12-19T10:00:00.000Z" });
  assert.deepEqual(writes[0][1], { onConflict: "key" });
  assert.equal(C.CART_VPS_HEARTBEAT_MS, 5 * 60 * 1000);
});

// ── QRIS GoPay: pencocokan nominal ───────────────────────────
process.env.GOPAY_NOTIFY_SECRET = "s3cret";
process.env.GOPAY_STORE_NAME = "Skyra Store";

function gopayDb(orders) {
  const inserts = [];
  const from = (table) => {
    if (table === "gopay_mutations") {
      const sel = {};
      for (const m of ["select", "eq", "gte", "limit"]) sel[m] = () => sel;
      sel.then = (res) => Promise.resolve({ data: [], error: null }).then(res);
      return { insert: async (row) => { inserts.push(row); return { error: null }; }, select: () => sel };
    }
    if (table === "admin_audit_log") {
      const sel = {};
      for (const m of ["select", "eq", "in", "limit"]) sel[m] = () => sel;
      sel.then = (res) => Promise.resolve({ data: [], error: null }).then(res);
      return sel;
    }
    const q = { _f: [] };
    for (const m of ["select", "eq", "gte", "lte", "or", "limit", "in", "is"]) q[m] = (...a) => { q._f.push([m, a]); return q; };
    q.then = (res) => {
      let rows = orders.slice();
      for (const [m, [k, v]] of q._f) {
        if (m === "eq") rows = rows.filter((o) => String(o[k]) === String(v));
        if (m === "is") rows = rows.filter((o) => (v === null ? o[k] == null : o[k] === v));
        if (m === "in") rows = rows.filter((o) => v.includes(o[k]));
        if (m === "gte" && k !== "paid_at") rows = rows.filter((o) => o[k] >= v);
        if (m === "lte") rows = rows.filter((o) => o[k] <= v);
        if (m === "or") rows = rows.filter((o) => ["pending_payment", "expired"].includes(o.status));
      }
      return Promise.resolve({ data: rows, error: null }).then(res);
    };
    return q;
  };
  return { from, inserts };
}
function gopay(orders) {
  _resetGuardsForTest();
  const db = gopayDb(orders);
  const alerts = [];
  const confirmed = [];
  const h = makeGopayNotifyHandler({
    supabase: db,
    confirmPaid: async (id) => { confirmed.push(id); return { ok: true }; },
    notifyAdmin: async (t) => alerts.push(t),
    respond: (_res, status, body) => ({ status, body }),
  });
  const pay = (amount) => {
    const r = Readable.from([Buffer.from(JSON.stringify({ title: "Pembayaran QRIS diterima", text: `Rp${amount.toLocaleString("id-ID")} di Skyra Store`, app: "GoPay Merchant", posted_at: String(Math.random()) }))]);
    r.headers = { "x-skyra-key": "s3cret", "content-type": "application/json" };
    return h(r, {});
  };
  return { pay, db, alerts, confirmed };
}
// Keranjang 3 baris: ditagih Rp150.123 (kode unik 123), pecahan baris 50.041 / 50.041 / 50.041.
const cartRows = (status = "pending_payment", over = {}) =>
  [1, 2, 3].map((i) => ({
    id: `c${i}`, order_code: `SKY-20261219-CART0${i}`, status, payment_method: "qris_gopay", total_idr: 50041, created_at: new Date().toISOString(), custom_data: {},
    cart_id: "c1", cart_index: i, cart_size: 3, cart_code: "SKY-20261219-CART01", cart_total_idr: 150123,
    payment_meta: { base_total_idr: 50000, unique_code_idr: 41, cart: { base_total_idr: 150000, unique_code_idr: 123 } },
    ...over,
  }));

test("gopay: uang masuk = total keranjang → konfirmasi lewat baris PERTAMA saja (sekali)", async () => {
  const { pay, confirmed, alerts, db } = gopay(cartRows());
  const r = await pay(150123);
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, ["c1"]);
  assert.equal(r.body.order_code, "SKY-20261219-CART01");
  assert.match(alerts.join("\n"), /keranjang 3 item/);
  assert.equal(db.inserts.at(-1).result, "matched");
});

test("gopay: uang masuk = pecahan SATU baris keranjang → TIDAK dikonfirmasi (bukan tagihan)", async () => {
  const { pay, confirmed, db } = gopay(cartRows());
  const r = await pay(50041);
  assert.equal(r.body.matched, false);
  assert.deepEqual(confirmed, []);
  assert.notEqual(db.inserts.at(-1).result, "matched");
});

test("gopay: order tunggal tetap dicocokkan seperti biasa walau ada keranjang berpecahan sama", async () => {
  const single = { id: "s1", order_code: "SKY-20261219-SINGLE", status: "pending_payment", payment_method: "qris_gopay", total_idr: 50041, created_at: new Date().toISOString(), custom_data: {} };
  const { pay, confirmed } = gopay([...cartRows(), single]);
  const r = await pay(50041);
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, ["s1"]);
});

test("gopay: keranjang dan order tunggal bernominal tagihan sama → ambigu, tidak ada yang dikonfirmasi", async () => {
  const single = { id: "s1", order_code: "SKY-20261219-SINGLE", status: "pending_payment", payment_method: "qris_gopay", total_idr: 150123, created_at: new Date().toISOString(), custom_data: {} };
  const { pay, confirmed, db } = gopay([...cartRows(), single]);
  const r = await pay(150123);
  assert.equal(r.body.matched, false);
  assert.equal(r.body.candidates, 2);
  assert.deepEqual(confirmed, []);
  assert.equal(db.inserts.at(-1).result, "ambiguous");
});

test("gopay: keranjang kedaluwarsa → TIDAK dikonfirmasi otomatis, alert menyebut kode keranjang", async () => {
  const { pay, confirmed, alerts } = gopay(cartRows("expired"));
  const r = await pay(150123);
  assert.equal(r.body.matched, false);
  assert.equal(r.body.expired, "SKY-20261219-CART01");
  assert.deepEqual(confirmed, []);
  assert.match(alerts.join("\n"), /SKY-20261219-CART01.*keranjang 3 item.*KEDALUWARSA/s);
});

test("gopay: salah nominal dekat total keranjang → 'near' memakai angka keranjang, bukan pecahan baris", async () => {
  const { pay, confirmed, db } = gopay(cartRows());
  const r = await pay(150000); // lupa kode unik
  assert.equal(r.body.matched, false);
  assert.equal(r.body.near, 1);
  assert.deepEqual(confirmed, []);
  assert.deepEqual(db.inserts.at(-1).candidates, [{ order_code: "SKY-20261219-CART01", total_idr: 150123 }]);
  // dekat pecahan baris (50.000) → bukan near-miss keranjang
  const b = gopay(cartRows());
  const r2 = await b.pay(50000);
  assert.equal(r2.body.near, undefined);
});

test("gopay: cek kolom cart GAGAL (bukan 'kolom tidak ada') → pencarian digagalkan, TIDAK jatuh ke bentuk lama", async () => {
  // Bentuk lama (total_idr saja) akan mencocokkan Rp50.041 dengan satu baris keranjang.
  for (const mode of ["error", "throw"]) {
    _resetGuardsForTest();
    const inner = gopayDb(cartRows());
    const db = {
      inserts: inner.inserts,
      from: (table) => {
        const q = inner.from(table);
        if (table !== "orders") return q;
        const select = q.select;
        q.select = (cols) => {
          if (cols === "cart_id") {
            return { limit: async () => { if (mode === "throw") throw new Error("fetch failed"); return { data: null, error: { code: "57014", message: "statement timeout" } }; } };
          }
          return select(cols);
        };
        return q;
      },
    };
    const alerts = [];
    const confirmed = [];
    const h = makeGopayNotifyHandler({ supabase: db, confirmPaid: async (id) => { confirmed.push(id); return { ok: true }; }, notifyAdmin: async (t) => alerts.push(t), respond: (_r, status, body) => ({ status, body }) });
    const send = (amount) => {
      const r = Readable.from([Buffer.from(JSON.stringify({ title: "Pembayaran QRIS diterima", text: `Rp${amount.toLocaleString("id-ID")} di Skyra Store`, app: "GoPay Merchant", posted_at: String(Math.random()) }))]);
      r.headers = { "x-skyra-key": "s3cret", "content-type": "application/json" };
      return h(r, {});
    };
    for (const amount of [50041, 150123]) {
      const r = await send(amount);
      assert.equal(r.body.matched, false, `${mode} ${amount}`);
      assert.equal(r.body.message, "lookup failed");
    }
    assert.deepEqual(confirmed, []);
    assert.deepEqual(db.inserts.map((m) => m.result), ["lookup_failed", "lookup_failed"]);
    assert.match(alerts.join("\n"), /gagal mencari order, cek manual/);
  }
});

test("qrisPayable: payment_meta tidak diminta dua kali di select", async () => {
  const selects = [];
  const db = {
    from: () => {
      const q = {};
      q.select = (cols) => { selects.push(cols); return q; };
      for (const m of ["eq", "is", "gte", "lte", "or"]) q[m] = () => q;
      q.limit = async () => ({ data: [], error: null });
      return q;
    },
  };
  await C.qrisPayable(db, "order_code, total_idr, payment_meta", (q) => q.limit(1));
  await C.qrisPayable(db, "order_code", (q) => q.limit(1));
  const withMeta = selects.filter((c) => c.startsWith("order_code, total_idr, payment_meta"));
  assert.ok(withMeta.length >= 2);
  for (const c of selects) assert.ok((c.match(/payment_meta/g) || []).length <= 1, c);
  assert.ok(selects.some((c) => c.startsWith("order_code, cart_id") && c.endsWith(", payment_meta")));
});

// ── Email: satu "payment received" per keranjang ─────────────
test("email keranjang: satu email mendaftar semua item, total = nominal satu pembayaran, tanpa data internal", () => {
  const anchor = {
    order_code: "SKY-20261219-CART01", cart_code: "SKY-20261219-CART01", cart_id: "c1", cart_total_idr: 150123, game_name: "Sky: Children of the Light", product_name: "Item A", qty: 1, total_idr: 50041,
    custom_data: { gifter_code: "NAT", gifter_rate_idr_at_pick: 15000 }, supplier: "manual", payment_meta: { cart: { usd_total: 1 } },
  };
  const items = [
    { order_code: "SKY-20261219-CART01", product_name: "Item A", qty: 1, total_idr: 50041 },
    { order_code: "SKY-20261219-CART02", product_name: "Item <B>", qty: 2, total_idr: 50041 },
    { order_code: "SKY-20261219-CART03", product_name: "Item C", qty: 1, total_idr: 50041 },
  ];
  const mail = buildEmail(anchor, "paid", null, { cartItems: items });
  assert.equal(mail.subject, "Payment received — order SKY-20261219-CART01");
  assert.match(mail.text, /Items: 3 items/);
  assert.match(mail.text, /Item 1: Item A — Rp50\.041/);
  assert.match(mail.text, /Item 2: Item <B> × 2 — Rp50\.041/);
  assert.match(mail.text, /Total paid: Rp150\.123/);
  assert.match(mail.text, /https:\/\/skyra\.id\/order\/SKY-20261219-CART01/);
  assert.match(mail.html, /Item &lt;B&gt; × 2/);
  for (const part of [mail.html, mail.text]) assert.doesNotMatch(part, /NAT|15000|gifter|manual|supplier|modal/i);
  // tanpa cartItems → email satu order yang lama, tidak berubah
  const single = buildEmail({ order_code: "SKY-1", game_name: "G", product_name: "P", qty: 1, total_idr: 1000 }, "paid");
  assert.match(single.text, /Quantity: 1\nTotal paid: Rp1\.000/);
});

test("email keranjang campur game: nama game di tiap baris item", () => {
  const anchor = { order_code: "SKY-1", cart_code: "SKY-1", cart_id: "c1", cart_total_idr: 150123, game_name: "Sky via ID", custom_data: {} };
  const items = [
    { order_code: "SKY-1", game_name: "Sky via ID", product_name: "Item A", qty: 1, total_idr: 50041 },
    { order_code: "SKY-2", game_name: "Mobile Legends", product_name: "86 Diamonds", qty: 1, total_idr: 100082 },
  ];
  const mail = buildEmail(anchor, "paid", null, { cartItems: items });
  assert.match(mail.text, /Game: 2 games/);
  assert.match(mail.text, /Item 1: Sky via ID — Item A — Rp50\.041/);
  assert.match(mail.text, /Item 2: Mobile Legends — 86 Diamonds — Rp100\.082/);
  assert.match(mail.text, /Total paid: Rp150\.123/);
  // satu game → sama seperti sebelumnya
  const one = buildEmail(anchor, "paid", null, { cartItems: items.map((it) => ({ ...it, game_name: "Sky via ID" })) });
  assert.match(one.text, /Game: Sky via ID\nItems: 2 items\nItem 1: Item A — Rp50\.041/);
});

// ── SQL: migrasi 2026121910 di PGlite ────────────────────────
const DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
const MIG = path.join(DIR, "migrations/2026121910_cart_checkout.sql");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = !PGlite ? "PGlite tidak terpasang" : !fs.existsSync(MIG) ? "migrasi 2026121910_cart_checkout.sql tidak ada (JOKI_MIGRATION_DIR)" : false;

const U1 = "aaaaaaaa-0000-4000-8000-000000000001";
const U2 = "aaaaaaaa-0000-4000-8000-000000000002";
const uid = (c, i) => `${c}0000000-0000-4000-8000-00000000000${i}`;

async function freshDb() {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = new PGlite();
  await db.exec(S.PGLITE_STUB);
  // Kolom & fungsi produksi yang tidak ada di stub (dibaca dari DB produksi 19/12/2026).
  await db.exec(`
    alter table public.orders add column if not exists friend_added_at timestamptz;
    alter table public.orders add column if not exists scheduled_send_at timestamptz;
    alter table public.orders add column if not exists doku_channel text;
    create unique index orders_qris_gopay_pending_amount_uidx on public.orders (total_idr) where payment_method = 'qris_gopay' and status = 'pending_payment';
    create table public.wallets (user_id uuid primary key, balance_idr bigint not null default 0, updated_at timestamptz default now());
    drop table if exists public.wallet_tx;
    create table public.wallet_tx (id bigserial primary key, user_id uuid, tx_type text, amount_idr bigint, balance_after bigint, description text,
      related_order_id uuid references public.orders(id) on delete set null, midtrans_order_id text, created_at timestamptz default now());
    create or replace function public.apply_wallet_tx(p_user_id uuid, p_tx_type text, p_amount_idr bigint, p_description text, p_related_order_id uuid default null, p_midtrans_order_id text default null)
    returns jsonb language plpgsql security definer as $f$
    declare v_balance bigint;
    begin
      select balance_idr into v_balance from wallets where user_id = p_user_id for update;
      if v_balance is null then insert into wallets (user_id, balance_idr) values (p_user_id, 0); v_balance := 0; end if;
      v_balance := v_balance + p_amount_idr;
      if v_balance < 0 then raise exception 'Insufficient balance (need %, have %)', abs(p_amount_idr), v_balance - p_amount_idr; end if;
      update wallets set balance_idr = v_balance, updated_at = now() where user_id = p_user_id;
      insert into wallet_tx (user_id, tx_type, amount_idr, balance_after, description, related_order_id, midtrans_order_id)
      values (p_user_id, p_tx_type, p_amount_idr, v_balance, p_description, p_related_order_id, p_midtrans_order_id);
      return jsonb_build_object('balance', v_balance, 'ok', true);
    end $f$;
    create or replace function public.generate_order_code() returns text language sql as $f$ select 'SKY-20261219-' || upper(substr(md5(random()::text), 1, 6)) $f$;
    insert into auth.users (id) values ('${U1}'), ('${U2}');
  `);
  await db.exec(fs.readFileSync(MIG, "utf8"));
  return db;
}
// Sisipkan satu keranjang (c = huruf hex pembeda id). totals = total_idr tiap baris.
async function addCart(db, c, totals, o = {}) {
  const cartTotal = o.cartTotal ?? sum(totals);
  for (let i = 1; i <= totals.length; i++) {
    await db.query(
      `insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, user_id, payment_method, status, custom_data,
         cart_id, cart_index, cart_size, cart_code, cart_total_idr)
       values ($1,$2,$3,'G','P',1,$4,$4,'08',$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [uid(c, i), `SKY-${c}-${i}`, o.slug || "sky-via-id", totals[i - 1], o.user ?? U1, o.method || "qris_gopay", (o.statuses && o.statuses[i - 1]) || "pending_payment",
        JSON.stringify((o.custom && o.custom[i - 1]) || {}), uid(c, 1), i, totals.length, `SKY-${c}-1`, cartTotal],
    );
  }
}
const statuses = async (db, c) => (await db.query(`select status::text s from public.orders where cart_id = $1 order by cart_index`, [uid(c, 1)])).rows.map((r) => r.s);

test("SQL: migrasi idempoten; order lama tidak tersentuh; fungsi hanya untuk service_role", { skip }, async () => {
  const db = await freshDb();
  await db.exec(fs.readFileSync(MIG, "utf8")); // apply ulang
  const idx = (await db.query(`select indexname from pg_indexes where tablename = 'orders' and indexname like 'orders_qris_gopay%'`)).rows.map((r) => r.indexname);
  assert.deepEqual(idx, ["orders_qris_gopay_payable_amount_uidx"]);
  const acl = (await db.query(`select has_function_privilege('anon','public.cart_pay_wallet(uuid,uuid,text)','execute') a, has_function_privilege('authenticated','public.cart_pay_wallet(uuid,uuid,text)','execute') b, has_function_privilege('service_role','public.cart_pay_wallet(uuid,uuid,text)','execute') c`)).rows[0];
  assert.deepEqual([acl.a, acl.b, acl.c], [false, false, true]);
  // order tunggal: perubahan status tidak menyentuh order lain
  await db.exec(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method) values
    ('${uid("e", 1)}','SKY-S1','x','G','P',1,1000,1000,'08','qris_gopay'), ('${uid("e", 2)}','SKY-S2','x','G','P',1,2000,2000,'08','qris_gopay')`);
  await db.exec(`update public.orders set status = 'paid', paid_at = now() where order_code = 'SKY-S1'`);
  assert.equal((await db.query(`select status::text s from public.orders where order_code = 'SKY-S2'`)).rows[0].s, "pending_payment");
  // bentuk kolom cart dijaga: setengah terisi / baris pertama bukan cart_id → ditolak
  await assert.rejects(db.query(`update public.orders set cart_id = id where order_code = 'SKY-S2'`), /orders_cart_shape_chk/);
  await assert.rejects(db.query(`update public.orders set cart_id = '${uid("e", 1)}', cart_index = 1, cart_size = 1, cart_code = 'X', cart_total_idr = 1 where order_code = 'SKY-S2'`), /orders_cart_shape_chk/);
  await assert.rejects(db.query(`update public.orders set cart_id = id, cart_index = 1, cart_size = 21, cart_code = 'X', cart_total_idr = 1 where order_code = 'SKY-S2'`), /orders_cart_shape_chk/);
});

test("SQL invarian (b): satu baris keranjang dibayar → SEMUA baris paid dalam pernyataan yang sama", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [50041, 50041, 50041], { cartTotal: 150123 });
  // jalur panel/bot: update SATU baris (bukan baris pertama) — paid_at & metode ikut ke semua baris
  await db.query(`update public.orders set status = 'paid', paid_at = '2026-12-19T10:00:00Z', payment_method = 'manual' where id = $1 and status in ('pending_payment','expired')`, [uid("a", 2)]);
  const rows = (await db.query(`select status::text s, paid_at, payment_method m from public.orders where cart_id = $1 order by cart_index`, [uid("a", 1)])).rows;
  assert.deepEqual(rows.map((r) => r.s), ["paid", "paid", "paid"]);
  assert.deepEqual(new Set(rows.map((r) => new Date(r.paid_at).toISOString())), new Set(["2026-12-19T10:00:00.000Z"]));
  assert.deepEqual(rows.map((r) => r.m), ["manual", "manual", "manual"]);
  // keranjang kedaluwarsa yang dibayar telat: expired → paid juga serempak
  await addCart(db, "b", [1000, 2000], { statuses: ["expired", "expired"] });
  await db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [uid("b", 1)]);
  assert.deepEqual(await statuses(db, "b"), ["paid", "paid"]);
  // setelah dibayar, tiap baris berdiri sendiri: done / failed / refund satu baris tidak menyentuh baris lain
  await db.query(`update public.orders set status = 'done' where id = $1`, [uid("a", 1)]);
  await db.query(`update public.orders set status = 'failed' where id = $1`, [uid("a", 2)]);
  await db.query(`update public.orders set status = 'refunded', refunded_at = now() where id = $1`, [uid("a", 2)]);
  assert.deepEqual(await statuses(db, "a"), ["done", "refunded", "paid"]);
  // retry baris gagal (failed → paid) tidak memicu apa pun di baris lain
  await db.query(`update public.orders set status = 'failed' where id = $1`, [uid("a", 3)]);
  await db.query(`update public.orders set status = 'paid' where id = $1`, [uid("a", 3)]);
  assert.deepEqual(await statuses(db, "a"), ["done", "refunded", "paid"]);
});

test("SQL invarian (b): ada baris yang tidak bisa dibayar → TIDAK ADA yang berubah (semua atau tidak sama sekali)", { skip }, async () => {
  const db = await freshDb();
  // keadaan tidak konsisten yang dipaksakan saat insert: satu baris sudah cancelled
  await addCart(db, "a", [1000, 2000, 3000], { statuses: ["pending_payment", "cancelled", "pending_payment"] });
  await assert.rejects(db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [uid("a", 1)]), /cannot be paid partially/);
  assert.deepEqual(await statuses(db, "a"), ["pending_payment", "cancelled", "pending_payment"]);
  assert.equal((await db.query(`select count(*)::int n from public.orders where cart_id = $1 and paid_at is not null`, [uid("a", 1)])).rows[0].n, 0);
});

test("SQL: expired dan batal-sebelum-bayar berlaku untuk seluruh keranjang; sesudah dibayar tidak", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [1000, 2000, 3000]);
  await db.query(`update public.orders set status = 'expired' where id = $1 and status = 'pending_payment'`, [uid("a", 3)]);
  assert.deepEqual(await statuses(db, "a"), ["expired", "expired", "expired"]);
  await addCart(db, "b", [1000, 2000]);
  await db.query(`update public.orders set status = 'cancelled' where id = $1 and status = 'pending_payment'`, [uid("b", 2)]);
  assert.deepEqual(await statuses(db, "b"), ["cancelled", "cancelled"]);
  // keranjang batal tidak bisa ditandai bayar lewat pintu biasa (guard status pemanggil) — 0 baris
  const r = await db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1 and status in ('pending_payment','expired')`, [uid("b", 1)]);
  assert.equal(r.affectedRows, 0);
  // keranjang yang sudah dibayar: membatalkan/expire satu baris tidak menyeret baris lain
  await addCart(db, "c", [1000, 2000]);
  await db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [uid("c", 1)]);
  await db.query(`update public.orders set status = 'cancelled' where id = $1`, [uid("c", 2)]);
  assert.deepEqual(await statuses(db, "c"), ["paid", "cancelled"]);
});

test("SQL: Sky Gift 'sudah berteman' — baris ber-friend_preselected langsung dijadwalkan saat keranjang dibayar", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [1000, 2000, 3000], { slug: "sky-via-gift", custom: [{ friend_preselected: false }, { friend_preselected: true }, {}] });
  await db.query(`update public.orders set status = 'paid', paid_at = '2026-12-19T10:00:00Z' where id = $1`, [uid("a", 1)]);
  const rows = (await db.query(`select status::text s, friend_added_at f, scheduled_send_at t from public.orders where cart_id = $1 order by cart_index`, [uid("a", 1)])).rows;
  assert.deepEqual(rows.map((r) => r.s), ["paid", "paid", "paid"]);
  assert.deepEqual(rows.map((r) => (r.t ? new Date(r.t).toISOString() : null)), [null, "2026-12-19T10:00:00.000Z", null]);
  assert.deepEqual(rows.map((r) => !!r.f), [false, true, false]);
});

test("SQL: kode unik QRIS — tagihan keranjang & order tunggal tidak boleh sama; pecahan baris boleh kembar", { skip }, async () => {
  const db = await freshDb();
  // tiga baris berpecahan sama persis (dulu akan menabrak indeks unik total_idr)
  await addCart(db, "a", [50041, 50041, 50041], { cartTotal: 150123 });
  const single = (code, total, method = "qris_gopay") =>
    db.query(`insert into public.orders (order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method) values ($1,'x','G','P',1,$2,$2,'08',$3)`, [code, total, method]);
  await single("SKY-S1", 50041); // sama dengan pecahan baris → boleh (bukan tagihan)
  await assert.rejects(single("SKY-S2", 150123), /orders_qris_gopay_payable_amount_uidx/); // sama dengan tagihan keranjang
  await assert.rejects(single("SKY-S3", 50041), /orders_qris_gopay_payable_amount_uidx/); // dua order tunggal: aturan lama tetap
  await single("SKY-S4", 150123, "paypal"); // metode lain tidak ikut
  // keranjang kedua dengan tagihan sama → ditolak; INSERT banyak baris gagal seutuhnya (tidak ada baris tersisa)
  await assert.rejects(
    db.query(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method, cart_id, cart_index, cart_size, cart_code, cart_total_idr) values
      ($1,'SKY-b-2','x','G','P',1,1,100082,'08','qris_gopay',$2,2,2,'SKY-b-1',150123),
      ($2,'SKY-b-1','x','G','P',1,1,50041,'08','qris_gopay',$2,1,2,'SKY-b-1',150123)`, [uid("b", 2), uid("b", 1)]),
    /orders_qris_gopay_payable_amount_uidx/,
  );
  assert.equal((await db.query(`select count(*)::int n from public.orders where cart_id = $1`, [uid("b", 1)])).rows[0].n, 0);
  // keranjang pertama dibayar → nominalnya bebas dipakai tagihan baru
  await db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [uid("a", 1)]);
  await single("SKY-S5", 150123);
  // id baris yang sama dua kali (permintaan identik berulang) → primary key menolak seluruh INSERT
  await assert.rejects(addCart(db, "a", [1, 2, 3]), /orders_pkey/);
});

test("SQL invarian (d): cart_pay_wallet memotong saldo SEKALI sebesar total keranjang, semua baris paid; panggilan ulang tidak memotong lagi", { skip }, async () => {
  const db = await freshDb();
  await db.query(`insert into public.wallets (user_id, balance_idr) values ($1, 100000)`, [U1]);
  await addCart(db, "a", [10000, 20000, 30000], { method: "wallet" });
  const pay = (c, u = U1) => db.query(`select public.cart_pay_wallet($1, $2, 'Order X · 3 items') r`, [uid(c, 1), u]);
  const r1 = (await pay("a")).rows[0].r;
  assert.equal(r1.ok, true);
  assert.equal(r1.already, false);
  assert.equal(Number(r1.balance), 40000);
  assert.deepEqual(await statuses(db, "a"), ["paid", "paid", "paid"]);
  const tx = (await db.query(`select tx_type, amount_idr::int a, related_order_id rid from public.wallet_tx`)).rows;
  assert.deepEqual(tx, [{ tx_type: "spend", a: -60000, rid: uid("a", 1) }]);
  // ulang (retry / klik ganda) → already, saldo & wallet_tx tidak berubah
  const r2 = (await pay("a")).rows[0].r;
  assert.deepEqual([r2.ok, r2.already], [true, true]);
  assert.equal((await db.query(`select count(*)::int n from public.wallet_tx`)).rows[0].n, 1);
  assert.equal(Number((await db.query(`select balance_idr b from public.wallets where user_id = $1`, [U1])).rows[0].b), 40000);
  // refund SATU baris (wallet, tanpa potongan) tidak menyentuh baris lain
  await db.query(`update public.orders set status = 'failed' where id = $1`, [uid("a", 2)]);
  assert.equal(Number((await db.query(`select public.refund_fee_idr(o) f from public.orders o where id = $1`, [uid("a", 2)])).rows[0].f), 0);
  assert.deepEqual(await statuses(db, "a"), ["paid", "failed", "paid"]);
});

test("SQL: cart_pay_wallet gagal → tidak ada yang berubah (saldo kurang / bukan pemilik / total tidak cocok / sudah expired)", { skip }, async () => {
  const db = await freshDb();
  await db.query(`insert into public.wallets (user_id, balance_idr) values ($1, 50000), ($2, 999999)`, [U1, U2]);
  const pay = (c, u = U1) => db.query(`select public.cart_pay_wallet($1, $2, 'x') r`, [uid(c, 1), u]);
  const untouched = async (c, st) => {
    assert.deepEqual(await statuses(db, c), st);
    assert.equal((await db.query(`select count(*)::int n from public.wallet_tx`)).rows[0].n, 0);
    assert.equal(Number((await db.query(`select balance_idr b from public.wallets where user_id = $1`, [U1])).rows[0].b), 50000);
    assert.equal(Number((await db.query(`select balance_idr b from public.wallets where user_id = $1`, [U2])).rows[0].b), 999999);
  };
  await addCart(db, "a", [30000, 30000], { method: "wallet" });
  await assert.rejects(pay("a"), /Insufficient balance/);
  await untouched("a", ["pending_payment", "pending_payment"]);
  // dompet orang lain tidak bisa membayar keranjang ini
  await assert.rejects(pay("a", U2), /does not belong to this wallet/);
  await untouched("a", ["pending_payment", "pending_payment"]);
  // keranjang non-wallet tidak bisa dibayar saldo
  await addCart(db, "b", [1000, 2000], { method: "qris_gopay" });
  await assert.rejects(pay("b"), /does not belong to this wallet/);
  await untouched("b", ["pending_payment", "pending_payment"]);
  // jumlah baris ≠ cart_total_idr → ditolak
  await addCart(db, "c", [1000, 2000], { method: "wallet", cartTotal: 2999 });
  await assert.rejects(pay("c"), /is not payable/);
  await untouched("c", ["pending_payment", "pending_payment"]);
  // sudah expired / baris kurang
  await addCart(db, "d", [1000, 2000], { method: "wallet", statuses: ["expired", "expired"] });
  await assert.rejects(pay("d"), /is not payable/);
  await untouched("d", ["expired", "expired"]);
  await assert.rejects(pay("f"), /cart not found/);
});

test("SQL: fee refund baris keranjang QRIS memakai tier total keranjang; order tunggal tidak berubah", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [50041, 50041, 50041], { cartTotal: 150123 });
  await addCart(db, "b", [40000, 50000]);
  await db.exec(`insert into public.orders (order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method, status) values
    ('SKY-S1','x','G','P',1,1,50041,'08','qris_gopay','done'), ('SKY-S2','x','G','P',1,1,150123,'08','qris_gopay','done'), ('SKY-S3','x','G','P',1,1,150123,'08','wallet','done')`);
  const fee = async (where) => Number((await db.query(`select public.refund_fee_idr(o) f from public.orders o where ${where}`)).rows[0].f);
  assert.equal(await fee(`id = '${uid("a", 2)}'`), Math.ceil(50041 * 0.007)); // keranjang > Rp100rb
  assert.equal(await fee(`id = '${uid("b", 1)}'`), 0); // keranjang ≤ Rp100rb
  assert.equal(await fee(`order_code = 'SKY-S1'`), 0);
  assert.equal(await fee(`order_code = 'SKY-S2'`), Math.ceil(150123 * 0.007));
  assert.equal(await fee(`order_code = 'SKY-S3'`), 0);
});

test("SQL: paid_at kosong di baris yang diubah → diisi trigger, sama untuk seluruh keranjang", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [1000, 2000, 3000]);
  await db.query(`update public.orders set status = 'paid' where id = $1`, [uid("a", 2)]); // tanpa paid_at
  const rows = (await db.query(`select status::text s, paid_at from public.orders where cart_id = $1 order by cart_index`, [uid("a", 1)])).rows;
  assert.deepEqual(rows.map((r) => r.s), ["paid", "paid", "paid"]);
  assert.ok(rows.every((r) => r.paid_at));
  assert.equal(new Set(rows.map((r) => new Date(r.paid_at).toISOString())).size, 1);
});

test("SQL: baris keranjang yang dibatalkan sebelum bayar TIDAK bisa ditandai paid satu per satu (cancelled → paid diblokir)", { skip }, async () => {
  const db = await freshDb();
  await addCart(db, "a", [1000, 2000]);
  await db.query(`update public.orders set status = 'cancelled' where id = $1`, [uid("a", 1)]);
  assert.deepEqual(await statuses(db, "a"), ["cancelled", "cancelled"]);
  await assert.rejects(db.query(`update public.orders set status = 'paid', paid_at = now() where id = $1`, [uid("a", 2)]), /cancelled cart line cannot be marked paid/);
  assert.deepEqual(await statuses(db, "a"), ["cancelled", "cancelled"]);
  // order tunggal: cancelled → paid tetap seperti dulu (dipakai alur batal-oleh-pembeli Heart/Joki)
  await db.exec(`insert into public.orders (order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, phone, payment_method, status) values ('SKY-S1','x','G','P',1,1,1000,'08','qris_gopay','cancelled')`);
  await db.exec(`update public.orders set status = 'paid', paid_at = now() where order_code = 'SKY-S1'`);
  assert.equal((await db.query(`select status::text s from public.orders where order_code = 'SKY-S1'`)).rows[0].s, "paid");
});

test("SQL: generate_order_codes(n) — n kode berbeda dalam satu panggilan, 1..20, hanya service_role", { skip }, async () => {
  const db = await freshDb();
  const codes = (await db.query(`select public.generate_order_codes(20) c`)).rows[0].c;
  assert.equal(codes.length, 20);
  assert.equal(new Set(codes).size, 20);
  for (const c of codes) assert.match(c, /^SKY-\d{8}-[0-9A-F]{6}$/);
  assert.equal((await db.query(`select public.generate_order_codes(1) c`)).rows[0].c.length, 1);
  await assert.rejects(db.query(`select public.generate_order_codes(0)`), /1\.\.20/);
  await assert.rejects(db.query(`select public.generate_order_codes(21)`), /1\.\.20/);
  const acl = (await db.query(`select has_function_privilege('anon','public.generate_order_codes(integer)','execute') a, has_function_privilege('service_role','public.generate_order_codes(integer)','execute') c`)).rows[0];
  assert.deepEqual([acl.a, acl.c], [false, true]);
});
