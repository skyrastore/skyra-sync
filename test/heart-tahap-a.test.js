// Tahap A: hook router-on-paid, validasi settings & friend code, daftar aksi admin.
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const H = await import("../src/heart/hooks.js");
const A = await import("../src/heart/actions.js");

test("isHeartOrder mengenali supplier heart / slug heart-sky-service", () => {
  assert.equal(H.isHeartOrder({ supplier: "heart" }), true);
  assert.equal(H.isHeartOrder({ game_slug: "heart-sky-service", supplier: "manual" }), true);
  assert.equal(H.isHeartOrder({ supplier: "manual", game_slug: "sky-via-gift" }), false);
  assert.equal(H.isHeartOrder(null), false);
});

test("kickHeartRouter tidak melakukan apa pun saat HEART_ENABLED mati", async () => {
  const prev = process.env.HEART_ENABLED;
  process.env.HEART_ENABLED = "false";
  assert.equal(await H.kickHeartRouter({ supplier: "heart" }, "test"), null);
  process.env.HEART_ENABLED = "true";
  assert.equal(await H.kickHeartRouter({ supplier: "uniplay" }, "test"), null); // bukan Heart
  process.env.HEART_ENABLED = prev ?? "";
});

test("validSetting: whitelist kunci + batas", () => {
  assert.equal(A.validSetting("store_open", "true").ok, true);
  assert.equal(A.validSetting("store_open", "yes").ok, false);
  assert.equal(A.validSetting("reorder_discount_pct", "1").value, "1");
  assert.equal(A.validSetting("reorder_discount_pct", "99").ok, false);
  assert.equal(A.validSetting("default_worker_pct", "-1").ok, false);
  assert.equal(A.validSetting("HEART_TG_TOKEN", "x").ok, false);
  assert.equal(A.validSetting("announcement", "a".repeat(400)).value.length, 300);
  assert.equal(A.validSetting("announcement_expires_at", "bukan tanggal").ok, false);
});

test("parseFriendCodes memecah & menormalkan", () => {
  assert.deepEqual(A.parseFriendCodes("abcd-1234-efgh, WXYZ-0000-1111;qqqq-wwww-eeee"), ["ABCD-1234-EFGH", "WXYZ-0000-1111", "QQQQ-WWWW-EEEE"]);
  assert.deepEqual(A.parseFriendCodes(""), []);
});

test("aksi admin Tahap A terdaftar", () => {
  for (const k of ["heart_cancel", "heart_edit", "heart_worker_disable", "heart_worker_enable", "heart_setting_set", "heart_blacklist_add", "heart_blacklist_remove", "heart_price_set"])
    assert.equal(typeof A.HEART_ADMIN_ACTIONS[k], "function", k);
});
