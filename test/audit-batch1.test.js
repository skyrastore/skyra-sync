import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ vouchers_claimed: [], admin_alerts: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const { reclaimVoucherOnRevive, releaseVoucherClaim } = await import("../src/voucher-claims.js");

const order = { id: "o1", order_code: "SKY-1", user_id: "u1", voucher_code: "HEMAT", voucher_discount_idr: 5000 };

test("voucher: dibayar setelah expired → reservasi dipasang lagi", async () => {
  db.tables.vouchers_claimed = [{ user_id: "u1", voucher_code: "HEMAT", used_at: null, used_order_id: null }];
  const r = await reclaimVoucherOnRevive(order, { supabase: db, recordAlert: async () => {} });
  assert.equal(r.ok, true);
  assert.equal(db.tables.vouchers_claimed[0].used_order_id, "o1");
  assert.ok(db.tables.vouchers_claimed[0].used_at);
});

test("voucher: sudah dipakai order lain → peringatan, tidak ditimpa", async () => {
  db.tables.vouchers_claimed = [{ user_id: "u1", voucher_code: "HEMAT", used_at: "2026-12-14T00:00:00Z", used_order_id: "o2" }];
  const alerts = [];
  const r = await reclaimVoucherOnRevive(order, { supabase: db, recordAlert: async (m) => alerts.push(m) });
  assert.equal(r.doubleUse, true);
  assert.equal(alerts.length, 1);
  assert.equal(db.tables.vouchers_claimed[0].used_order_id, "o2");
});

test("voucher: batal → reservasi milik order ini dilepas; VIP dilewati", async () => {
  db.tables.vouchers_claimed = [{ user_id: "u1", voucher_code: "HEMAT", used_at: "x", used_order_id: "o1" }];
  await releaseVoucherClaim(order, { supabase: db });
  assert.equal(db.tables.vouchers_claimed[0].used_at, null);
  assert.equal((await reclaimVoucherOnRevive({ ...order, voucher_discount_idr: 0 }, { supabase: db })).skipped, true);
});
