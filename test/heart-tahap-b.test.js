// Tahap B: panel worker (tampilan data sendiri) + backup.
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const L = await import("../src/heart/logic.js");
const A = await import("../src/heart/actions.js");
const B = await import("../src/heart/backup.js");

// 12/12/2026 16:00 WIB = 09:00 UTC (sudah lewat reset 15:00)
const NOW = new Date("2026-12-12T09:00:00Z");

test("nextResetAt = reset 15:00 WIB berikutnya", () => {
  assert.equal(L.nextResetAt(NOW, 15).toISOString(), "2026-12-13T08:00:00.000Z");
  assert.equal(L.nextResetAt(new Date("2026-12-12T07:59:00Z"), 15).toISOString(), "2026-12-12T08:00:00.000Z");
});

test("workerTask: instant/special/reguler/event", () => {
  assert.deepEqual(L.workerTask({ product_type: "instant", queue_status: "running", qty: 500, sent: 200 }, NOW), { kind: "send", amount: 300 });
  assert.deepEqual(L.workerTask({ product_type: "special", queue_status: "expired", qty: 100, sent: 0 }, NOW), { kind: "send", amount: 100 });
  assert.equal(L.workerTask({ product_type: "instant", queue_status: "running", qty: 100, sent: 100 }, NOW), null);
  assert.deepEqual(L.workerTask({ product_type: "reguler", queue_status: "running", qty: 1000, sent: 0, bot_added: false, daily_limit: 25 }, NOW), { kind: "add_bot", amount: 0 });
  // sudah kirim setelah reset 15:00 hari ini → bukan tugas
  assert.equal(L.workerTask({ product_type: "reguler", queue_status: "running", qty: 1000, sent: 25, bot_added: true, daily_limit: 25, last_delivery_at: "2026-12-12T08:30:00Z" }, NOW), null);
  // kirim kemarin → tugas hari ini, dibatasi sisa
  assert.deepEqual(L.workerTask({ product_type: "event", queue_status: "running", qty: 300, sent: 280, bot_added: true, daily_limit: 100, last_delivery_at: "2026-12-11T09:00:00Z" }, NOW), { kind: "send_today", amount: 20 });
  assert.equal(L.workerTask({ product_type: "reguler", queue_status: "paused", qty: 1000, sent: 0, bot_added: true, daily_limit: 25 }, NOW), null);
  assert.equal(L.workerTask({ product_type: "event", queue_status: "preorder", qty: 300, sent: 0 }, NOW), null);
});

test("workerOrderView: hanya kolom whitelist (tanpa harga/upah/voucher)", () => {
  const h = { order_id: "o1", product_type: "reguler", queue_status: "running", qty: 1000, sent: 50, daily_limit: 25, friend_codes: ["ABCD-EFGH"], customer_name: "Ana", contact: null, worker_rate_snap: 9999, price_usd: 10, voucher_code: "X", voucher_disc_idr: 5000, refund_idr: 1000, legacy_raw: { a: 1 }, bot_added: true, last_delivery_at: "2026-12-11T09:00:00Z" };
  const v = L.workerOrderView(h, { order_code: "ABC123", phone: "0812", email: "a@b.c", total_idr: 50000 }, NOW, 15);
  for (const k of ["email", "worker_rate_snap", "price_usd", "voucher_code", "voucher_disc_idr", "refund_idr", "legacy_raw", "total_idr", "subtotal_idr", "worker_id"]) assert.equal(k in v, false, k);
  assert.equal(v.order_code, "ABC123");
  assert.equal(v.contact, "0812");
  assert.equal("email" in v, false); // tahap 2 #7: email pembeli tidak ke worker
  assert.equal(v.left, 950);
  assert.equal(v.can_send_today, true);
  assert.deepEqual(v.task, { kind: "send_today", amount: 25 });
});

test("ratingSummary", () => {
  assert.deepEqual(L.ratingSummary([]), { count: 0, avg: null, dist: [0, 0, 0, 0, 0] });
  assert.deepEqual(L.ratingSummary([{ rating: 5 }, { rating: 4 }, { rating: 4 }, { rating: null }]), { count: 3, avg: 4.33, dist: [0, 0, 0, 2, 1] });
});

test("aksi worker: baca & tulis terdaftar, daftar baca hanya fungsi baca", () => {
  for (const k of ["me", "my_queue", "order_detail", "my_history", "my_ratings", "my_payroll", "my_payroll_detail", "set_note", "send_hearts", "send_today", "send_all", "mark_bot_added", "toggle_pause", "set_status", "adjust_delivery"]) assert.equal(typeof A.HEART_WORKER_ACTIONS[k], "function", k);
  for (const k of A.HEART_WORKER_READ_ACTIONS) assert.ok(A.HEART_WORKER_ACTIONS[k], k);
  for (const w of ["set_note", "send_hearts", "send_all", "adjust_delivery", "set_status"]) assert.equal(A.HEART_WORKER_READ_ACTIONS.has(w), false);
  // tidak ada aksi admin yang bocor ke worker
  for (const k of Object.keys(A.HEART_WORKER_ACTIONS)) assert.equal(k.startsWith("heart_"), false);
});

test("backup: nama file & rotasi 8", () => {
  assert.equal(B.backupFileName(new Date("2026-12-13T20:00:00Z")), "heart-2026-12-13T20-00-00-000Z.json.gz");
  const names = Array.from({ length: 10 }, (_, i) => `heart-2026-12-${String(i + 1).padStart(2, "0")}T00-00-00-000Z.json.gz`).concat(["lain.txt"]);
  assert.deepEqual(B.filesToPrune(names), ["heart-2026-12-02T00-00-00-000Z.json.gz", "heart-2026-12-01T00-00-00-000Z.json.gz"]);
  assert.ok(B.HEART_BACKUP_TABLES.some(([t]) => t === "heart_deliveries"));
});

test("notif worker berisi link panel /worker", async () => {
  const N = await import("../src/heart/notify.js");
  const m = N.buildAssignMessage({ order: { order_code: "ABC123", phone: "0812" }, heart: { product_type: "instant", qty: 100, customer_name: "Ana", friend_codes: [] } });
  assert.match(m, /🔗 Panel: https:\/\/skyra\.id\/worker/);
  assert.match(N.buildDailyReminder("John", [{ order_code: "X", customer_name: "A", sent: 0, qty: 100, daily: 25 }]), /\/worker/);
});

test("pengingat harian: order belum add bot ikut diingatkan (paling atas)", async () => {
  const N = await import("../src/heart/notify.js");
  const m = N.buildDailyReminder("John", [], [{ order_code: "SKY-20261214-F4293D", customer_name: "Iyan", qty: 250 }]);
  assert.match(m, /Belum add bot: 1/);
  assert.match(m, /SKY-20261214-F4293D/);
  assert.ok(m.indexOf("Belum add bot") < m.indexOf("perlu dikirim hari ini"));
  // tanpa order add-bot: format lama
  assert.doesNotMatch(N.buildDailyReminder("John", [{ order_code: "X", customer_name: "A", sent: 0, qty: 100, daily: 25 }]), /Belum add bot/);
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("export async function dailyReminder"), src.indexOf("// ═══ KIRIM"));
  assert.doesNotMatch(fn, /\.eq\("bot_added", true\)/);
  assert.match(fn, /needBot = rows\.filter\(\(h\) => !h\.bot_added\)/);
});

test("link grup WA worker Heart (parity Joki): validasi & ikut di workerSelf", async () => {
  assert.deepEqual(A.normWaGroupUrl(""), { value: null });
  assert.deepEqual(A.normWaGroupUrl("  https://chat.whatsapp.com/AbC  "), { value: "https://chat.whatsapp.com/AbC" });
  assert.deepEqual(A.normWaGroupUrl("https://wa.me/628123"), { value: "https://wa.me/628123" });
  assert.ok(A.normWaGroupUrl("http://chat.whatsapp.com/x").error);
  assert.ok(A.normWaGroupUrl("javascript:alert(1)").error);
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  assert.match(src, /const WORKER_EDITABLE = \["tg_chat_id", "wa_group_url"/);
  assert.match(src, /wa_group_url: w\.wa_group_url \|\| null/);
});
