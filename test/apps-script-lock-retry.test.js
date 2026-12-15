// Kunci script LPH habis → coba lagi 2× (20–40 dtk) dalam run yang sama; cron HEART/JOKI WEB digeser.
import test from "node:test";
import assert from "node:assert/strict";
import { callWithLockRetry, isLockTimeout, lockBackoffMs } from "../src/apps-script-lock-retry.js";
import { syncHeartSheet } from "../src/heart/sheet.js";

const LOCK = "Exception: Batas waktu penguncian habis: skrip lain sedang dijalankan.";

test("deteksi pesan lock timeout (ID & EN)", () => {
  assert.equal(isLockTimeout(LOCK), true);
  assert.equal(isLockTimeout("Exception: Lock timeout: another process was holding the lock for too long."), true);
  assert.equal(isLockTimeout("Unauthorized"), false);
});

test("jeda 20–40 detik", () => {
  assert.equal(lockBackoffMs(() => 0), 20000);
  assert.ok(lockBackoffMs(() => 0.999) < 40000);
});

test("lock lalu sukses → tanpa error; jeda 2× tercatat", async () => {
  const waits = [];
  let n = 0;
  const { data, retried } = await callWithLockRetry(async () => (++n < 3 ? { error: LOCK } : { ok: true }), { sleep: async (ms) => waits.push(ms), rand: () => 0.5 });
  assert.deepEqual(data, { ok: true });
  assert.equal(retried, 2);
  assert.deepEqual(waits, [30000, 30000]);
});

test("lock terus → berhenti setelah 3 percobaan, error dikembalikan", async () => {
  let n = 0;
  const { data } = await callWithLockRetry(async () => (n++, { error: LOCK }), { sleep: async () => {} });
  assert.equal(n, 3);
  assert.equal(data.error, LOCK);
});

test("error lain tidak diulang", async () => {
  let n = 0;
  await callWithLockRetry(async () => (n++, { error: "Unauthorized" }), { sleep: async () => {} });
  assert.equal(n, 1);
});

test("syncHeartSheet: lock sekali → retry dalam run yang sama, tidak throw", async () => {
  const b = { select: () => b, eq: () => b, not: () => b, or: () => b, order: () => b, limit: () => Promise.resolve({ data: [{ id: "1", order_code: "SKY-1", status: "done", paid_at: "2026-12-20T09:00:00Z", total_idr: 20000, payment_method: "qris_gopay" }] }), in: () => Promise.resolve({ data: [{ order_id: "1", product_type: "instant", qty: 100, worker_rate_snap: 14000, customer_name: "A", price_usd: 2 }] }) };
  const supabase = { from: (t) => (t === "heart_workers" ? { select: () => Promise.resolve({ data: [] }) } : b) };
  let calls = 0;
  const fetchImpl = async () => ({ json: async () => (++calls === 1 ? { error: LOCK } : { ok: true, inserted: 1, updated: 0 }) });
  const env = { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "s", DOKU_ENV: "production" };
  const r = await syncHeartSheet({ supabase, fetchImpl, env, lockSleep: async () => {} });
  assert.equal(calls, 2);
  assert.equal(r.pushed, 1);
  const fetchLock = async () => ({ json: async () => ({ error: LOCK }) });
  await assert.rejects(syncHeartSheet({ supabase, fetchImpl: fetchLock, env, lockSleep: async () => {} }), /HEART WEB Apps Script: Exception: Batas waktu/);
});

test("cron HEART WEB & JOKI WEB tidak di menit yang sama, dan tidak di :00/:05/:10", async () => {
  const { HEART_WEB_SHEET_CRON } = await import("../src/heart/cron.js");
  const { JOKI_WEB_SHEET_CRON, cronPlan } = await import("../src/joki/cron.js");
  const mins = (e) => e.split(" ")[0].split(",").map(Number);
  const h = mins(HEART_WEB_SHEET_CRON);
  const j = mins(JOKI_WEB_SHEET_CRON);
  assert.equal(h.length, 4);
  assert.equal(j.length, 4);
  assert.equal(h.some((m) => j.includes(m)), false);
  for (const m of [...h, ...j]) assert.ok(m % 5 !== 0, `menit ${m}`);
  assert.ok(cronPlan({ JOKI_ENABLED: "true" }).jobs.some(([e, n]) => n === "joki-web-sheet" && e === JOKI_WEB_SHEET_CRON));
});
