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

test("price guard: panel & notif HP tanpa angka modal (panelText + scrub)", async () => {
  const pushed = [];
  const before = db.tables.admin_alerts.length;
  const tgText = "💸 <b>Modal UniPlay > harga jual</b>\n\nOrder: <code>SKY-20261213-ABC123</code>\nModal UniPlay: <b>Rp 21.500</b>\nHarga jual: <b>Rp 20.000</b>";
  await recordAlert(tgText, {
    kind: "price_guard", level: "important", orderCode: "SKY-20261213-ABC123",
    panelText: "💸 Modal UniPlay > harga jual\nOrder: SKY-20261213-ABC123\nHarga jual: Rp 20.000",
  }, { supabase: db, pushAlert: async (p) => pushed.push(p) });
  const row = db.tables.admin_alerts[before];
  assert.equal(row.kind, "price_guard");
  assert.doesNotMatch(row.title + row.body, /21\.500/);
  assert.doesNotMatch(JSON.stringify(pushed), /21\.500/);
});

test("scrub: baris modal/laba/cost tanpa panelText tetap disamarkan", async () => {
  const { scrubSensitive } = await import("../src/admin-alerts.js");
  assert.equal(scrubSensitive("Modal UniPlay: Rp 21.500\nHarga jual: Rp 20.000"), "Modal UniPlay: (disembunyikan)\nHarga jual: Rp 20.000");
  assert.equal(scrubSensitive("UniPlay cost Rp 21.500 > sell price Rp 20.000"), "UniPlay cost (disembunyikan) > sell price Rp 20.000");
  assert.equal(scrubSensitive("Laba hari ini Rp1.000.000"), "Laba hari ini (disembunyikan)");
});

test("dedup: alasan price guard dikenali (notifyFailed tidak mencatat ulang)", async () => {
  const { isPriceGuardReason } = await import("../src/admin-alerts.js");
  assert.equal(isPriceGuardReason("UniPlay cost Rp 21.500 > sell price Rp 20.000"), true);
  assert.equal(isPriceGuardReason("price guard: UniPlay cost Rp 1 > sell price Rp 0"), true);
  assert.equal(isPriceGuardReason("UniPlay FAILED: no reason"), false);
  assert.equal(isPriceGuardReason(null), false);
});
