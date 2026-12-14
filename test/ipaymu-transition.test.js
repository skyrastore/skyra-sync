import { test } from "node:test";
import assert from "node:assert/strict";
import { ipaymuTransition as t } from "../src/ipaymu-transition.js";

test("paid hanya dari belum-bayar & belum refund", () => {
  for (const s of ["pending_payment", "expired", "cancelled"]) assert.equal(t({ status: s }, "paid").apply, true);
  assert.equal(t({ status: "paid" }, "paid").apply, false);
  assert.equal(t({ status: "done" }, "paid").apply, false);
  assert.equal(t({ status: "fulfilling" }, "paid").apply, false);
  const f = t({ status: "failed", refunded_at: "2026-12-14T00:00:00Z" }, "paid");
  assert.equal(f.apply, false);
  assert.equal(f.alert, true);
  assert.equal(t({ status: "expired", refunded_at: "x" }, "paid").apply, false);
});

test("status gagal/expired tidak menurunkan order yang sudah dibayar", () => {
  for (const s of ["paid", "fulfilling", "done", "failed", "expired", "cancelled"]) {
    assert.equal(t({ status: s }, "expired").apply, false, s);
    assert.equal(t({ status: s }, "cancelled").apply, false, s);
  }
  assert.equal(t({ status: "pending_payment" }, "expired").apply, true);
});

test("refund/gagal dari iPaymu untuk order dibayar → tidak diubah tapi admin diberi tahu", () => {
  const r = t({ status: "done" }, "refunded");
  assert.equal(r.apply, false);
  assert.equal(r.alert, true);
  assert.equal(t({ status: "expired" }, "failed").alert, false);
});
