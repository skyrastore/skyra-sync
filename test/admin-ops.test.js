// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ admin_audit_log: [], vouchers: [], vip_members: [], games: [], products: [], wallets: [], admin_alerts: [] });
const USERS = [{ id: "u-1", email: "Buyer@Mail.com" }];
db.auth = { admin: { listUsers: async ({ page }) => ({ data: { users: page === 1 ? USERS : [] }, error: null }) } };
const rpcCalls = [];
db.rpc = async (fn, args) => {
  rpcCalls.push({ fn, args });
  return { data: { balance: 15000 }, error: null };
};

mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", {
  namedExports: {
    pullPricelist: async () => ({ success: true, upserted: 3, skipped: 1, deactivated: 0 }),
    fetchGifters: async () => ({ fetched_at: "x", gifters: [{ name: "NAT", sisa_usd: 4, rate_idr: 16000, modal_idr: 1, akun_xbox: "secret" }] }),
  },
});
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 123456 } });
mock.module("../src/nightly-balance.js", {
  namedExports: { postBalanceUpdate: async (p) => ({ success: true, data: { gifters: p.gifters.map((g) => ({ name: g.name, selisih_usd: 1.5 })) } }) },
});

const { handleOps, safeGifterRow } = await import("../src/admin-ops.js");
const actor = { user_id: "a-1", label: "owner@mail" };

test("wallet adjust: email case-insensitive, RPC admin_add, audit", async () => {
  const r = await handleOps("ops_wallet_adjust", { email: "buyer@mail.com", mode: "add", amount: 5000, note: "kompensasi" }, actor);
  assert.equal(r.ok, true, r.message);
  assert.equal(rpcCalls[0].args.p_tx_type, "admin_add");
  assert.equal(rpcCalls[0].args.p_amount_idr, 5000);
  assert.equal(db.tables.admin_audit_log.at(-1).action, "wallet_adjust");
  const sub = await handleOps("ops_wallet_adjust", { email: "buyer@mail.com", mode: "sub", amount: 2000, note: "salah input" }, actor);
  assert.equal(rpcCalls[1].args.p_amount_idr, -2000);
  assert.equal(sub.ok, true);
});

test("wallet adjust: alasan wajib, user tak ada → 404", async () => {
  assert.equal((await handleOps("ops_wallet_adjust", { email: "buyer@mail.com", mode: "add", amount: 1, note: "" }, actor)).ok, false);
  const r = await handleOps("ops_wallet_adjust", { email: "nobody@mail.com", mode: "add", amount: 1, note: "test" }, actor);
  assert.equal(r.status, 404);
});

test("voucher create: aturan sama dengan /voucher_new", async () => {
  const r = await handleOps("ops_voucher_create", { code: "welcome10", min: 100000, pct: 10, days: 30 }, actor);
  assert.equal(r.ok, true, r.message);
  const v = db.tables.vouchers[0];
  assert.equal(v.code, "WELCOME10");
  assert.equal(v.discount_type, "percentage");
  assert.equal(v.per_user_limit, 1);
  assert.equal(v.is_public, true);
  assert.equal(v.max_uses, null);
  const off = await handleOps("ops_voucher_off", { code: "WELCOME10" }, actor);
  assert.equal(off.ok, true);
  assert.equal(db.tables.vouchers[0].is_active, false);
});

test("vip on/off", async () => {
  assert.equal((await handleOps("ops_vip_on", { email: "buyer@mail.com" }, actor)).ok, true);
  assert.equal(db.tables.vip_members.length, 1);
  assert.equal((await handleOps("ops_vip_off", { email: "buyer@mail.com" }, actor)).ok, true);
});

test("game & stock toggle", async () => {
  db.tables.games.push({ slug: "mlbb", name: "MLBB", is_active: true });
  db.tables.products.push({ id: "11111111-1111-4111-8111-111111111111", name: "5 DM", supplier_sku: "x", is_available: true });
  assert.equal((await handleOps("ops_game_toggle", { slug: "mlbb", on: false }, actor)).ok, true);
  assert.equal(db.tables.games[0].is_active, false);
  assert.equal((await handleOps("ops_stock_toggle", { product_id: "11111111-1111-4111-8111-111111111111", on: false }, actor)).ok, true);
  assert.equal(db.tables.products[0].is_available, false);
});

test("game & stock toggle: produk/game Heart ditolak", async () => {
  db.tables.games.push({ slug: "heart-sky-service", name: "Heart", is_active: true });
  db.tables.products.push({ id: "22222222-2222-4222-8222-222222222222", name: "Instant 100 Heart", supplier: "heart", supplier_sku: "heart-instant-100", is_available: false });
  const g = await handleOps("ops_game_toggle", { slug: "heart-sky-service", on: false }, actor);
  assert.equal(g.ok, false);
  assert.match(g.message, /menu Heart/);
  assert.equal(db.tables.games.find((x) => x.slug === "heart-sky-service").is_active, true);
  const s = await handleOps("ops_stock_toggle", { product_id: "22222222-2222-4222-8222-222222222222", on: true }, actor);
  assert.equal(s.ok, false);
  assert.match(s.message, /menu Heart/);
  assert.equal(db.tables.products.find((x) => x.supplier === "heart").is_available, false);
});

test("gifters: kolom rate/modal/akun dibuang", async () => {
  const r = await handleOps("ops_gifters", {}, actor);
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.gifters[0], { name: "NAT", sisa_usd: 4 });
  assert.deepEqual(safeGifterRow({ rate_idr: 1, name: "A" }), { name: "A" });
});

test("pull sheet, saldo supplier, balance update", async () => {
  assert.match((await handleOps("ops_pull_sheet", {}, actor)).message, /diperbarui 3/);
  assert.equal((await handleOps("ops_supplier_saldo", {}, actor)).data.uniplay_idr, 123456);
  const b = await handleOps("ops_balance_update", { gifters: [{ name: "NAT", saldo_usd: "40.5" }], login_usd: "", roblox_usd: 12 }, actor);
  assert.equal(b.ok, true, b.message);
  assert.equal(b.data.gifters[0].selisih_usd, 1.5);
  assert.equal((await handleOps("ops_balance_update", { gifters: [] }, actor)).ok, false);
});
