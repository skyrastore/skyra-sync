// node --test --experimental-test-module-mocks test/
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ admin_alerts: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const { recordAlert, stripTgHtml, classify } = await import("../src/admin-alerts.js");

test("strip HTML Telegram", () => {
  assert.equal(stripTgHtml("🚨 <b>iPaymu</b> &lt;x&gt; <code>SKY-20261212-9097D5</code>"), "🚨 iPaymu <x> SKY-20261212-9097D5");
});

test("klasifikasi: client error & gopay sukses = info, lainnya penting", () => {
  assert.equal(classify("🚨 Client error x").level, "info");
  assert.equal(classify("✅ Auto-konfirmasi QRIS GoPay Rp1").level, "info");
  assert.equal(classify("💰 Uang masuk via QRIS GoPay — tidak cocok").level, "important");
  assert.equal(classify("apa saja", { kind: "reconcile", level: "important" }).level, "important");
});

test("simpan + push hanya untuk penting", async () => {
  const pushed = [];
  const push = async (p) => pushed.push(p);
  await recordAlert("🚨 <b>iPaymu: nominal nggak cocok</b>\n\nOrder: <code>SKY-20261212-9097D5</code>", {}, { supabase: db, pushAlert: push });
  await recordAlert("🚨 <b>Client error</b> x", { kind: "client_error", level: "info" }, { supabase: db, pushAlert: push });
  assert.equal(db.tables.admin_alerts.length, 2);
  assert.equal(db.tables.admin_alerts[0].order_code, "SKY-20261212-9097D5");
  assert.equal(db.tables.admin_alerts[0].title, "🚨 iPaymu: nominal nggak cocok");
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].url, "/admin/order?code=SKY-20261212-9097D5");
});

test("tidak melempar error walau DB/push gagal", async () => {
  const bad = { from: () => ({ insert: async () => { throw new Error("db down"); } }) };
  const r = await recordAlert("⚠️ test penting", {}, { supabase: bad, pushAlert: async () => { throw new Error("x"); } });
  assert.equal(r.level, "important");
});
