import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

mock.module("../src/supabase.js", { namedExports: { supabase: {} } });
mock.module("../src/sheet-sync.js", { namedExports: { pullPricelist: async () => ({}), fetchGifters: async () => ({}) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 0 } });
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async () => ({ success: true }) } });
const { handleOps } = await import("../src/admin-ops.js");

const actor = { user_id: "11111111-1111-4111-8111-111111111111", label: "seinaaru@gmail.com" };
const fresh = () =>
  makeDb({
    gopay_mutations: [{ id: 7, amount_idr: 93188, result: "unmatched", resolved_at: null }],
    orders: [
      { id: "o-exp", order_code: "SKY-20261214-9D01A6", status: "expired", total_idr: 93188 },
      { id: "o-can", order_code: "SKY-X", status: "cancelled", total_idr: 1 },
    ],
    admin_audit_log: [],
  });

test("cocokkan mutasi ke order kedaluwarsa → konfirmasi bayar + tandai beres + audit", async () => {
  const db = fresh();
  const calls = [];
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "sky-20261214-9d01a6" }, actor, { supabase: db, confirmPaid: async (id) => { calls.push(id); return { ok: true }; } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(calls, ["o-exp"]);
  const m = db.tables.gopay_mutations[0];
  assert.ok(m.resolved_at);
  assert.equal(m.resolved_order_code, "SKY-20261214-9D01A6");
  assert.equal(db.tables.admin_audit_log.at(-1).action, "gopay_resolve");
});

test("tandai beres tanpa order (mis. order WA) → tidak konfirmasi apa pun", async () => {
  const db = fresh();
  let called = 0;
  const r = await handleOps("ops_gopay_resolve", { id: 7, note: "order WA pika" }, actor, { supabase: db, confirmPaid: async () => { called++; return { ok: true }; } });
  assert.equal(r.ok, true);
  assert.equal(called, 0);
  assert.equal(db.tables.gopay_mutations[0].resolved_note, "order WA pika");
});

test("order dibatalkan ditolak, mutasi tetap terbuka", async () => {
  const db = fresh();
  const r = await handleOps("ops_gopay_resolve", { id: 7, order_code: "SKY-X" }, actor, { supabase: db, confirmPaid: async () => ({ ok: true }) });
  assert.equal(r.ok, false);
  assert.equal(db.tables.gopay_mutations[0].resolved_at, null);
});
