import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_KEY ||= "x";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "x";
const R = await import("../src/sheet-resync.js");

const web = (o = {}) => ({ id: "w1", order_code: "SKY-1", status: "done", order_source: "web", ...o });
const panel = (o = {}) => ({ id: "m1", order_code: "MN-1", status: "paid", order_source: "manual", manual_ref: "MN-1", manual_meta: { origin: "panel" }, ...o });

test("keputusan: sinkron → ok, beda → push, gagal 5× → satu peringatan", () => {
  assert.equal(R.resyncDecision(web(), { synced_status: "done" }), "ok");
  assert.equal(R.resyncDecision(web(), { synced_status: "paid", attempts: 0 }), "push");
  assert.equal(R.resyncDecision(web(), null), "push");
  assert.equal(R.resyncDecision(web(), { synced_status: "paid", attempts: 5 }), "alert");
  assert.equal(R.resyncDecision(web(), { synced_status: "paid", attempts: 5, alerted_at: "x" }), "silent");
});

test("order manual yang barisnya belum terkonfirmasi tidak dikirim ulang otomatis (cegah baris dobel)", () => {
  assert.equal(R.resyncDecision(panel(), null), "alert");
  assert.equal(R.resyncDecision(panel(), { alerted_at: "x" }), "silent");
  // Baris sudah terkonfirmasi (manual_ref = ID ORDER dari sheet) → update status aman diulang.
  assert.equal(R.resyncDecision(panel({ manual_ref: "LI-261222-231104-176", status: "done" }), { synced_status: "paid" }), "push");
  // Order lama hasil impor sheet tidak pernah ditulis balik dari sini.
  assert.equal(R.resyncDecision(panel({ manual_meta: { origin: "sheet" }, manual_ref: "GF-1" }), null), "ok");
});

test("tick: kirim ulang yang tertinggal, hitung gagal, batasi per putaran, peringatan sekali", async () => {
  const orders = [web({ id: "a", order_code: "SKY-A" }), web({ id: "b", order_code: "SKY-B" }), web({ id: "c", order_code: "SKY-C" }), panel({ id: "d", order_code: "MN-D", manual_ref: "MN-D" })];
  const syncById = new Map([["a", { synced_status: "done" }], ["b", { synced_status: "paid", attempts: 1 }], ["c", { synced_status: "paid", attempts: 5 }]]);
  const saved = []; const pushed = []; const alerts = [];
  const out = await R.resyncSheetTick({
    now: () => 1_800_000_000_000,
    load: async () => ({ orders, syncById }),
    save: async (id, patch) => saved.push([id, patch]),
    push: async (o) => { pushed.push(o.order_code); return { success: false, message: "timeout" }; },
    alert: async (text, o) => alerts.push([o.order_code, text]),
  });
  assert.deepEqual(pushed, ["SKY-B"]);
  assert.deepEqual(out, { checked: 4, pushed: 0, failed: 1, alerted: 2 });
  assert.equal(saved.find(([id]) => id === "b")[1].attempts, 2);
  assert.ok(saved.find(([id]) => id === "c")[1].alerted_at);
  assert.deepEqual(alerts.map((a) => a[0]).sort(), ["MN-D", "SKY-C"]);
  // Peringatan tidak memuat harga/modal.
  for (const [, t] of alerts) assert.doesNotMatch(t, /Rp|modal|laba/i);
});

test("tick: push berhasil tidak menambah hitungan gagal; maksimal 10 push per putaran", async () => {
  const orders = Array.from({ length: 14 }, (_, i) => web({ id: `o${i}`, order_code: `SKY-${i}` }));
  let n = 0; const saved = [];
  const out = await R.resyncSheetTick({ now: () => 1, load: async () => ({ orders, syncById: new Map() }), save: async (...a) => saved.push(a), push: async () => { n++; return { success: true }; }, alert: async () => {} });
  assert.equal(n, R.RESYNC_MAX_PER_TICK);
  assert.equal(out.pushed, 10);
  assert.equal(saved.length, 0);
});

test("pushOrderToSheet mencatat sinkron hanya saat berhasil; SQL mengaktifkan RLS dan mengisi awal", () => {
  const src = readFileSync(new URL("../src/sheet-sync.js", import.meta.url), "utf8");
  assert.match(src, /if \(r\?\.success && snap\?\.id && snap\.status\) await markSheetSynced\(snap\.id, snap\.status\)/);
  const sql = readFileSync(new URL("../sql/2026122301_order_sheet_sync.sql", import.meta.url), "utf8");
  assert.match(sql, /enable row level security/);
  assert.match(sql, /where paid_at is not null/);
  assert.doesNotMatch(sql, /create policy/i);
});
