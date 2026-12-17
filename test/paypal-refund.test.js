// Refund order PayPal (keputusan owner 17/12/2026):
//   • PayPal (order web) BISA refund: harga dasar order, fee PayPal (5% + $0,30) tidak kembali,
//     tanpa potongan 0,7%. manual = USD dasar (payment_meta.usd_base) lewat PayPal;
//     wallet = saldo Skyra Wallet + total_idr.
//   • Wise / legacy_wise / legacy_paypal tetap tidak bisa lewat sistem.
// Bagian 1: helper murni (src/money.js) + refundBreakdown bot. Bagian 2: aksi panel
// (refund_preview / refund_do) dengan DB palsu. Bagian 3: refund_order di PGlite memakai
// file migrasi web 2026121710_paypal_refund.sql (data SINTETIS).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeDb } from "./fake-db.js";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
// Tidak ada panggilan jaringan keluar dari tes ini (Telegram, Sheet, dll).
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: [] }) });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIG = path.resolve(HERE, "../../skyra-marketplace/supabase/migrations/2026121710_paypal_refund.sql");

const db = makeDb({ orders: [], admin_audit_log: [] });
const rpcCalls = [];
db.rpc = async (fn, args) => {
  rpcCalls.push({ fn, args });
  const o = db.tables.orders.find((x) => x.id === args.p_order_id);
  if (fn !== "refund_order" || !o) return { data: null, error: { message: "tidak dikenal" } };
  const usd = o.payment_method === "paypal" && args.p_mode === "manual" ? Number(o.payment_meta.usd_base) : null;
  Object.assign(o, { status: "refunded", refunded_at: "2026-12-17T03:00:00Z", refund_mode: args.p_mode });
  return { data: { ok: true, total_idr: o.total_idr, fee_idr: 0, net_idr: o.total_idr, mode: args.p_mode, refund_usd: usd }, error: null };
};
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: { pushOrderToSheet: async () => {}, fetchGifters: async () => ({ gifters: [] }), pokeStockRecompute: async () => {}, pullPricelist: async () => {} },
});
mock.module("../src/fulfill.js", { namedExports: { recheckUniPlayOrder: async () => ({ success: true }) } });

const M = await import("../src/money.js");
const HL = await import("../src/heart/logic.js");
const JL = await import("../src/joki/logic.js");
// refundBreakdown ASLI bot dipakai juga oleh aksi panel di bawah (sisanya dipalsukan
// supaya tes tidak pernah menghubungi Telegram).
const TG = await import("../src/telegram.js");
const refunded = [];
mock.module("../src/telegram.js", {
  namedExports: {
    notifyPaid: async () => {},
    notifyFulfilled: async () => {},
    notifyFailed: async () => {},
    notifyRefunded: async (o, r) => { refunded.push({ code: o.order_code, r }); },
    notifyAdmin: async () => {},
    renderCancelledCard: async () => {},
    renderProcessingCard: async () => {},
    buildInvoiceWaUrl: () => null,
    isInternationalPayment: TG.isInternationalPayment,
    keepsPaymentMethodOnConfirm: TG.keepsPaymentMethodOnConfirm,
    refundBreakdown: TG.refundBreakdown,
  },
});
const { ORDER_ACTIONS, refundDoCore, _drainSideEffects } = await import("../src/order-actions.js");
const actor = { user_id: null, label: "test" };

// ═══ 1. helper murni ═════════════════════════════════════════
test("refundMethodBlock: PayPal web boleh; Wise / legacy_wise / legacy_paypal ditolak (panel, Heart, Joki sama)", () => {
  for (const L of [M, HL, JL]) {
    assert.equal(L.refundMethodBlock({ payment_method: "paypal" }), null);
    assert.equal(L.refundMethodBlock({ payment_method: "PayPal" }), null);
    for (const m of ["qris_gopay", "ipaymu", "wallet", "manual", "legacy_qris", null]) assert.equal(L.refundMethodBlock({ payment_method: m }), null, String(m));
    assert.equal(L.refundMethodBlock({ payment_method: "wise" }), "Order Wise tidak bisa di-refund");
    assert.equal(L.refundMethodBlock({ payment_method: "legacy_wise" }), "Order Wise tidak bisa di-refund");
    assert.match(L.refundMethodBlock({ payment_method: "legacy_paypal" }), /PayPal lama.*manual di luar sistem/);
  }
});

test("paypalRefundUsd: hanya usd_base tersimpan; kosong / bukan angka / > usd_total ditolak", () => {
  const P = (meta) => M.paypalRefundUsd({ payment_method: "paypal", payment_meta: meta });
  assert.deepEqual(P({ usd_base: 6.45, usd_total: 7.07 }), { usd: 6.45, error: null, feeDeducted: false });
  assert.deepEqual(P({ usd_base: "6.45", usd_total: "7.07" }), { usd: 6.45, error: null, feeDeducted: false });
  // Heart/Joki (USD pricelist, tanpa fee di atas harga): dipotong perkiraan fee PayPal 5% + $0,30 (owner 17/12/2026)
  assert.deepEqual(P({ usd_base: 3, usd_total: 3 }), { usd: 2.55, error: null, feeDeducted: true });
  assert.equal(P({ usd_base: "2.90", usd_total: "2.90" }).usd, 2.45); // setengah sen dibulatkan ke atas, sama dengan SQL
  assert.equal(P({ usd_base: 2.99, usd_total: 2.99 }).usd, 2.54);
  assert.equal(P({ usd_base: 20, usd_total: 20 }).usd, 18.7);
  assert.equal(P({ usd_base: 0.31, usd_total: 0.31 }).usd, null); // terlalu kecil → tidak ada yang dikirim balik
  for (const meta of [null, {}, { usd_total: 7.07 }, { usd_base: null, usd_total: 7.07 }, { usd_base: "abc", usd_total: 7.07 }, { usd_base: 0, usd_total: 7.07 }, { usd_base: true, usd_total: 7.07 }, { usd_base: "", usd_total: 7.07 }]) {
    const r = P(meta);
    assert.equal(r.usd, null, JSON.stringify(meta));
    assert.match(r.error, /tidak tercatat.*cek nominalnya manual/);
  }
  // tidak pernah mengembalikan lebih dari yang dibayar pembeli
  assert.match(P({ usd_base: 7.08, usd_total: 7.07 }).error, /tidak wajar/);
  assert.match(P({ usd_base: 7 }).error, /tidak wajar/);
  // TIDAK diturunkan dari usd_total (beda dengan paypalUsdBase untuk pembukuan)
  assert.equal(P({ usd_total: 7.07 }).usd, null);
});

test("refundModeBlock: PayPal manual butuh USD tercatat, wallet tidak; metode lain tidak berubah", () => {
  const noUsd = { payment_method: "paypal", payment_meta: { usd_total: 7.07 } };
  assert.match(M.refundModeBlock(noUsd, "manual"), /tidak tercatat/);
  assert.equal(M.refundModeBlock(noUsd, "wallet"), null);
  assert.equal(M.refundModeBlock({ payment_method: "paypal", payment_meta: { usd_base: 6.45, usd_total: 7.07 } }, "manual"), null);
  assert.equal(M.refundModeBlock({ payment_method: "qris_gopay" }, "manual"), null);
  assert.match(M.refundModeBlock({ payment_method: "wise" }, "wallet"), /Wise/);
  assert.match(M.refundModeBlock({ payment_method: "legacy_paypal" }, "manual"), /di luar sistem/);
});

test("refundBreakdown (bot & panel): PayPal fee 0; QRIS/VA/saldo tidak berubah", () => {
  assert.deepEqual(TG.refundBreakdown({ payment_method: "paypal", total_idr: 250000, admin_fee_idr: 0 }), { fee: 0, net: 250000 });
  // admin_fee_idr di order PayPal (seharusnya 0) tidak pernah jadi potongan
  assert.deepEqual(TG.refundBreakdown({ payment_method: "paypal", total_idr: 250000, admin_fee_idr: 4500 }), { fee: 0, net: 250000 });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "qris_gopay", total_idr: 250000 }), { fee: 1750, net: 248250 });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "qris_gopay", total_idr: 100000 }), { fee: 0, net: 100000 });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "ipaymu", doku_channel: "IPAYMU_QRIS", total_idr: 50000 }), { fee: 250, net: 49750 });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "ipaymu", doku_channel: "IPAYMU_VA", total_idr: 54500, admin_fee_idr: 4500 }), { fee: 4500, net: 50000 });
  assert.deepEqual(TG.refundBreakdown({ payment_method: "wallet", total_idr: 50000 }), { fee: 0, net: 50000 });
});

test("pembeli Joki: PayPal boleh minta refund, Wise tidak (teks Inggris)", () => {
  const base = { order: { paid_at: "x", status: "fulfilling" }, j: { queue_status: "running" }, slots: { services: [] } };
  assert.equal(JL.buyerRefundBlock({ ...base, order: { ...base.order, payment_method: "paypal" } }), null);
  for (const m of ["wise", "legacy_wise"]) assert.equal(JL.buyerRefundBlock({ ...base, order: { ...base.order, payment_method: m } }), "Wise payments are non-refundable.", m);
  assert.match(JL.buyerRefundBlock({ ...base, order: { ...base.order, payment_method: "legacy_paypal" } }), /handled by admin/);
});

// ═══ 2. aksi panel ═══════════════════════════════════════════
const ID = "22222222-2222-4222-8222-222222222222";
function seed(over = {}) {
  db.tables.orders.length = 0;
  db.tables.orders.push({ id: ID, order_code: "SKY-T-PP0001", status: "done", game_slug: "capcut", custom_data: {}, payment_method: "paypal", total_idr: 100000, admin_fee_idr: 0, user_id: "u1", payment_meta: { method: "paypal", usd_base: 6.45, usd_total: 7.07, idr_total: 100000, non_refundable: true }, ...over });
  rpcCalls.length = 0;
  refunded.length = 0;
}

test("refund_preview PayPal: fee 0 + usd_base untuk mode manual; wallet = rupiah dasar", async () => {
  seed();
  const m = await ORDER_ACTIONS.refund_preview(ID, "manual", actor);
  assert.equal(m.ok, true, m.message);
  assert.deepEqual({ total: m.data.total_idr, fee: m.data.fee_idr, net: m.data.net_idr, paypal: m.data.paypal, usd: m.data.usd_base, w: m.data.can_wallet }, { total: 100000, fee: 0, net: 100000, paypal: true, usd: 6.45, w: true });
  const w = await ORDER_ACTIONS.refund_preview(ID, "wallet", actor);
  assert.deepEqual([w.ok, w.data.fee_idr, w.data.net_idr], [true, 0, 100000]);
  assert.equal(rpcCalls.length, 0, "preview tidak mengubah apa pun");
});

test("refund_preview PayPal tanpa usd_base: manual ditolak (cek nominal manual), wallet tetap bisa; tamu: wallet ditolak", async () => {
  seed({ payment_meta: { method: "paypal", usd_total: 7.07, idr_total: 100000 } });
  const m = await ORDER_ACTIONS.refund_preview(ID, "manual", actor);
  assert.equal(m.ok, false);
  assert.match(m.message, /tidak tercatat.*cek nominalnya manual/);
  const w = await ORDER_ACTIONS.refund_preview(ID, "wallet", actor);
  assert.deepEqual([w.ok, w.data.net_idr, w.data.usd_base], [true, 100000, null]);
  seed({ user_id: null });
  assert.match((await ORDER_ACTIONS.refund_preview(ID, "wallet", actor)).message, /Order tamu/);
  // usd_base > usd_total
  seed({ payment_meta: { usd_base: 8, usd_total: 7.07 } });
  assert.match((await ORDER_ACTIONS.refund_preview(ID, "manual", actor)).message, /tidak wajar/);
});

test("refund_preview: Wise & legacy ditolak; QRIS tetap seperti dulu (tanpa usd)", async () => {
  seed({ payment_method: "wise", payment_meta: { method: "wise" } });
  assert.equal((await ORDER_ACTIONS.refund_preview(ID, "manual", actor)).message, "Order Wise tidak bisa di-refund");
  seed({ payment_method: "legacy_paypal", payment_meta: { legacy: true, usd: 5 } });
  assert.match((await ORDER_ACTIONS.refund_preview(ID, "manual", actor)).message, /manual di luar sistem/);
  seed({ payment_method: "qris_gopay", total_idr: 250000, payment_meta: null });
  const q = await ORDER_ACTIONS.refund_preview(ID, "manual", actor);
  assert.deepEqual([q.ok, q.data.fee_idr, q.data.net_idr, q.data.paypal, q.data.usd_base], [true, 1750, 248250, false, null]);
});

test("refund_do PayPal manual: RPC dipanggil, pesan menyebut USD; klik ulang = Sudah di-refund (tanpa RPC kedua)", async () => {
  seed();
  const r = await refundDoCore(ID, "manual", actor);
  assert.equal(r.ok, true, r.message);
  assert.match(r.message, /kirim balik lewat PayPal: \$6\.45/);
  assert.deepEqual([r.data.refund_usd, r.data.fee_idr, r.data.mode], [6.45, 0, "manual"]);
  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(Object.keys(rpcCalls[0].args).sort(), ["p_admin_label", "p_mode", "p_order_id"]); // p_fee_pct tidak pernah dikirim
  await _drainSideEffects();
  assert.equal(refunded.length, 1);
  const again = await refundDoCore(ID, "manual", actor);
  assert.deepEqual([again.ok, again.message], [true, "Sudah di-refund"]);
  assert.equal(rpcCalls.length, 1);
});

test("refund_do: PayPal tanpa usd_base → manual ditolak sebelum RPC, wallet jalan; Wise / legacy_paypal tidak pernah sampai RPC", async () => {
  seed({ payment_meta: { usd_total: 7.07 } });
  const m = await refundDoCore(ID, "manual", actor);
  assert.equal(m.ok, false);
  assert.match(m.message, /tidak tercatat/);
  assert.equal(rpcCalls.length, 0);
  const w = await refundDoCore(ID, "wallet", actor);
  assert.deepEqual([w.ok, w.message, w.data.refund_usd], [true, "Refund berhasil", null]);
  for (const pm of ["wise", "legacy_wise", "legacy_paypal"]) {
    seed({ payment_method: pm });
    const r = await refundDoCore(ID, "manual", actor);
    assert.equal(r.ok, false, pm);
    assert.equal(rpcCalls.length, 0, pm);
  }
  await _drainSideEffects();
});

// ═══ 2b. Heart: refund penuh admin (antrean tidak disentuh bila ditolak) ═══
test("Heart heart_refund_full: Wise ditolak; PayPal tanpa USD → manual ditolak & antrean utuh; PayPal dengan USD → refund + nominal USD", async () => {
  const HA = await import("../src/heart/actions.js");
  const HID = "33333333-3333-4333-8333-333333333333";
  const put = (over = {}) => {
    seed({ id: HID, order_code: "SKY-T-HEART1", status: "paid", game_slug: "heart-sky-service", supplier: "heart", user_id: null, payment_meta: { usd_total: 3 }, ...over });
    db.tables.heart_orders = [{ order_id: HID, queue_status: "waiting", sent: 0, worker_id: null, complaint: null, product_type: "reguler" }];
  };
  const q = () => db.tables.heart_orders[0].queue_status;
  put({ payment_method: "wise" });
  const w = await HA.HEART_ADMIN_ACTIONS.heart_refund_full({ order_id: HID, mode: "manual" }, actor);
  assert.deepEqual([w.ok, w.message, q()], [false, "Order Wise tidak bisa di-refund", "waiting"]);
  put({ payment_method: "legacy_paypal" });
  assert.match((await HA.HEART_ADMIN_ACTIONS.heart_cancel({ order_id: HID, mode: "manual" }, actor)).message, /manual di luar sistem/);
  assert.equal(q(), "waiting");
  put();
  const no = await HA.HEART_ADMIN_ACTIONS.heart_refund_full({ order_id: HID, mode: "manual" }, actor);
  assert.equal(no.ok, false);
  assert.match(no.message, /tidak tercatat/);
  assert.deepEqual([q(), db.tables.orders[0].status, rpcCalls.length], ["waiting", "paid", 0]);
  put({ payment_meta: { usd_base: 3, usd_total: 3 } }); // Heart: USD pricelist, tanpa fee PayPal
  const yes = await HA.HEART_ADMIN_ACTIONS.heart_refund_full({ order_id: HID, mode: "manual" }, actor);
  assert.equal(yes.ok, true, yes.message);
  assert.match(yes.message, /kirim balik lewat PayPal: \$3\.00/);
  assert.deepEqual([q(), db.tables.orders[0].status, rpcCalls.length], ["cancelled", "refunded", 1]);
  await _drainSideEffects();
});

// ═══ 3. refund_order (SQL, PGlite) ═══════════════════════════
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const missing = !PGlite ? "PGlite tidak terpasang (npm ci)" : !fs.existsSync(MIG) ? `migrasi tidak ada: ${MIG}` : null;
if (missing) test("tes refund_order PayPal butuh PGlite + migrasi web", () => assert.fail(missing));
const skip = missing ? missing : false;
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

test("refund_order (migrasi 2026121710): QRIS tetap, PayPal manual/wallet, Wise & legacy ditolak, idempoten", { skip }, async () => {
  const pg = new PGlite();
  // Skema minimal + refund_fee_idr SAMA dengan live (migrasi 2026121201) + dompet sederhana.
  await pg.exec(`
    create role service_role; create role anon; create role authenticated;
    create table public.orders (id uuid primary key, order_code text, status text, payment_method text, doku_channel text,
      total_idr numeric, admin_fee_idr numeric default 0, user_id uuid, payment_meta jsonb, refunded_at timestamptz, refund_mode text, refunded_by text, updated_at timestamptz);
    -- Constraint jenis transaksi SAMA dengan live (wallet_tx_tx_type_check): 'refund_wallet' ditolak.
    create table public.wallet_log (user_id uuid, tx_type text check (tx_type = any (array['topup','spend','refund','admin_add','admin_sub','bonus'])), amount bigint, description text, order_id uuid);
    create function public.refund_fee_idr(p_order orders) returns bigint language sql immutable as $$
      select case
        when p_order.payment_method = 'wallet' then 0
        when p_order.payment_method = 'ipaymu' and coalesce(p_order.doku_channel,'') ilike '%QRIS%'
          then ceil(p_order.total_idr::numeric * case when p_order.total_idr > 100000 then 0.007 else 0.005 end)::bigint
        when p_order.payment_method = 'qris_gopay'
          then case when p_order.total_idr > 100000 then ceil(p_order.total_idr::numeric * 0.007)::bigint else 0 end
        else coalesce(p_order.admin_fee_idr, 0)::bigint
      end $$;
    create function public.apply_wallet_tx(p_user_id uuid, p_tx_type text, p_amount_idr bigint, p_description text, p_related_order_id uuid default null, p_midtrans_order_id text default null)
      returns jsonb language plpgsql as $$
      begin
        insert into public.wallet_log values (p_user_id, p_tx_type, p_amount_idr, p_description, p_related_order_id);
        return jsonb_build_object('ok', true, 'balance', (select sum(amount) from public.wallet_log where user_id = p_user_id));
      end $$;
  `);
  const sql = fs.readFileSync(MIG, "utf8");
  await pg.exec(sql);
  await pg.exec(sql); // idempoten: dijalankan dua kali tidak apa-apa
  let n = 0;
  const add = async (o) => {
    const id = U(++n);
    await pg.query(
      "insert into public.orders (id, order_code, status, payment_method, total_idr, admin_fee_idr, user_id, payment_meta) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",
      [id, `R-${n}`, o.status || "done", o.method, o.total ?? 250000, o.admin_fee ?? 0, o.user ?? null, o.meta === undefined ? null : JSON.stringify(o.meta)],
    );
    return id;
  };
  const refund = async (id, mode) => (await pg.query("select public.refund_order($1,$2,'tes') r", [id, mode])).rows[0].r;
  const row = async (id) => (await pg.query("select status, refund_mode, refunded_by, payment_meta from public.orders where id=$1", [id])).rows[0];
  const USER = U(900001);
  const PP = { method: "paypal", usd_base: 16.13, usd_total: 17.24, idr_total: 250000, non_refundable: true };

  // QRIS: potongan 0,7% di atas Rp100rb TIDAK berubah; hasil JSON lama utuh + refund_usd null
  const q = await refund(await add({ method: "qris_gopay", user: USER }), "wallet");
  assert.deepEqual([q.ok, Number(q.total_idr), q.fee_idr, q.net_idr, q.mode, q.new_balance, q.refund_usd], [true, 250000, 1750, 248250, "wallet", 248250, null]);
  const qm = await add({ method: "qris_gopay", meta: { unique_code_idr: 12 } });
  const qr = await refund(qm, "manual");
  assert.deepEqual([qr.fee_idr, qr.net_idr, qr.refund_usd], [1750, 248250, null]);
  assert.deepEqual((await row(qm)).payment_meta, { unique_code_idr: 12 }, "payment_meta non-PayPal tidak disentuh");
  const va = await refund(await add({ method: "ipaymu", total: 54500, admin_fee: 4500 }), "manual");
  assert.deepEqual([va.fee_idr, va.net_idr], [4500, 50000]);

  // PayPal manual: fee 0, USD dasar dicatat, tidak ada transaksi dompet
  const pm = await add({ method: "paypal", user: USER, meta: PP });
  const before = (await pg.query("select count(*)::int c from public.wallet_log")).rows[0].c;
  const r1 = await refund(pm, "manual");
  assert.deepEqual([r1.ok, r1.fee_idr, Number(r1.fee_pct), r1.net_idr, r1.mode, r1.new_balance, Number(r1.refund_usd)], [true, 0, 0, 250000, "manual", null, 16.13]);
  assert.equal((await pg.query("select count(*)::int c from public.wallet_log")).rows[0].c, before);
  const after = await row(pm);
  assert.deepEqual([after.status, after.refund_mode, after.refunded_by, after.payment_meta.refund_usd, after.payment_meta.usd_total], ["refunded", "manual", "tes", 16.13, 17.24]);
  // sudah di-refund → ditolak (satu refund per order)
  // (sama dengan live: status sudah 'refunded' → guard status yang menolak lebih dulu)
  await assert.rejects(refund(pm, "manual"), /status is refunded|already refunded/);
  await assert.rejects(refund(pm, "wallet"), /status is refunded|already refunded/);
  assert.equal((await pg.query("select count(*)::int c from public.wallet_log")).rows[0].c, before, "refund kedua tidak menambah saldo");

  // PayPal wallet: saldo + total_idr penuh (tanpa 0,7% walau > Rp100rb), admin_fee_idr diabaikan
  const pw = await add({ method: "paypal", user: USER, admin_fee: 4500, meta: PP });
  const r2 = await refund(pw, "wallet");
  assert.deepEqual([r2.fee_idr, r2.net_idr, r2.new_balance, r2.refund_usd], [0, 250000, 498250, null]);
  const tx = (await pg.query("select tx_type, amount::int amount from public.wallet_log where order_id=$1", [pw])).rows;
  assert.deepEqual(tx, [{ tx_type: "refund", amount: 250000 }]);
  assert.equal((await row(pw)).payment_meta.refund_idr, 250000);
  // PayPal wallet untuk tamu → ditolak seperti biasa
  const pg1 = await add({ method: "paypal", meta: PP });
  await assert.rejects(refund(pg1, "wallet"), /guest/);
  assert.equal((await row(pg1)).status, "done");

  // PayPal tanpa usd_base (order lama) → manual ditolak, wallet tetap bisa
  for (const meta of [{ method: "paypal", usd_total: 17.24, idr_total: 250000 }, { usd_base: null, usd_total: 17.24 }, { usd_base: "abc", usd_total: 17.24 }, { usd_base: 0, usd_total: 17.24 }, null]) {
    const id = await add({ method: "paypal", user: USER, meta });
    await assert.rejects(refund(id, "manual"), /no usd_base/, JSON.stringify(meta));
    assert.equal((await row(id)).status, "done");
  }
  const old = await add({ method: "paypal", user: USER, total: 80000, meta: { method: "paypal", usd_total: 5.72, idr_total: 80000 } });
  assert.deepEqual([(await refund(old, "wallet")).net_idr], [80000]);
  // tidak pernah lebih dari yang dibayar: usd_base > usd_total / usd_total kosong → ditolak
  await assert.rejects(refund(await add({ method: "paypal", meta: { usd_base: 17.25, usd_total: 17.24 } }), "manual"), /exceeds usd_total/);
  await assert.rejects(refund(await add({ method: "paypal", meta: { usd_base: 17.25 } }), "manual"), /exceeds usd_total/);
  // Heart/Joki pricelist: usd_base = usd_total → boleh
  assert.equal(Number((await refund(await add({ method: "paypal", meta: { usd_base: 3, usd_total: 3 } }), "manual")).refund_usd), 2.55); // pricelist: dipotong perkiraan fee PayPal

  // Wise, legacy_wise, legacy_paypal tetap ditolak (kedua mode)
  for (const m of ["wise", "legacy_wise", "legacy_paypal", "Wise"]) {
    const id = await add({ method: m, user: USER, meta: { usd: 5 } });
    await assert.rejects(refund(id, "manual"), /non-refundable/, m);
    await assert.rejects(refund(id, "wallet"), /non-refundable/, m);
    assert.equal((await row(id)).status, "done");
  }
  // guard lain tidak berubah
  await assert.rejects(refund(await add({ method: "paypal", status: "paid", meta: PP }), "manual"), /only done\/failed/);
  await assert.rejects(refund(await add({ method: "paypal", meta: PP }), "bank"), /invalid refund mode/);
  assert.equal((await refund(await add({ method: "paypal", status: "failed", meta: PP }), "manual")).ok, true);
  // hak akses: hanya service_role
  const acl = (await pg.query("select has_function_privilege('anon', 'public.refund_order(uuid,text,text,numeric)', 'execute') a, has_function_privilege('service_role', 'public.refund_order(uuid,text,text,numeric)', 'execute') s")).rows[0];
  assert.deepEqual([acl.a, acl.s], [false, true]);

  // Heart/Joki (usd_base = usd_total): manual dipotong perkiraan fee PayPal 5% + $0,30; wallet tetap total_idr
  for (const [usd, want] of [[3, 2.55], [2.9, 2.45], [2.99, 2.54], [20, 18.7]]) {
    const id = await add({ method: "paypal", user: USER, total: 45000, meta: { method: "paypal", usd_base: usd, usd_total: usd, idr_total: 45000 } });
    const r = await refund(id, "manual");
    assert.deepEqual([r.ok, r.fee_idr, Number(r.refund_usd)], [true, 0, want], `pricelist $${usd}`);
    assert.equal(Number(M.paypalRefundUsd({ payment_method: "paypal", payment_meta: { usd_base: usd, usd_total: usd } }).usd), want, "helper VPS = SQL");
  }
  await assert.rejects(refund(await add({ method: "paypal", user: USER, meta: { usd_base: 0.31, usd_total: 0.31 } }), "manual"), /no usd_base|check the amount/);
  const hw = await refund(await add({ method: "paypal", user: USER, total: 45000, meta: { usd_base: 3, usd_total: 3 } }), "wallet");
  assert.deepEqual([hw.fee_idr, hw.net_idr, hw.refund_usd], [0, 45000, null]);
  await pg.close();
});
