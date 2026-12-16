// Kontrak bentuk body /worker/action (actor.user_id hanya dari server).
import test from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const { checkWorkerBody } = await import("../src/heart/api.js");

const U = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("checkWorkerBody menolak bentuk tidak valid", () => {
  assert.equal(checkWorkerBody(null).ok, false);
  assert.equal(checkWorkerBody([]).ok, false);
  assert.equal(checkWorkerBody({ action: "send_all" }).status, 401);
  assert.equal(checkWorkerBody({ action: "send_all", actor: { user_id: "abc" } }).status, 401);
  assert.equal(checkWorkerBody({ action: "send_all", actor: { user_id: 5 } }).status, 401);
  assert.equal(checkWorkerBody({ action: "send_all", actor: [U] }).status, 401);
  assert.equal(checkWorkerBody({ action: "DROP TABLE", actor: { user_id: U } }).status, 400);
  assert.equal(checkWorkerBody({ action: "send_all", params: [1], actor: { user_id: U } }).status, 400);
  const ok = checkWorkerBody({ action: "send_all", params: { kind: "reguler" }, actor: { user_id: U.toUpperCase(), worker_id: "x" } });
  assert.deepEqual(ok, { ok: true, userId: U });
});

test("checkWorkerBody: mode lihat admin (view_as_worker_id)", () => {
  const W = "6f1c2b9e-1d2a-4c3b-8e4f-5a6b7c8d9e0f";
  assert.deepEqual(checkWorkerBody({ action: "me", actor: { user_id: U, view_as_worker_id: W.toUpperCase() } }), { ok: true, userId: U, viewAsWorkerId: W });
  assert.equal(checkWorkerBody({ action: "me", actor: { user_id: U, view_as_worker_id: "abc" } }).status, 400);
  assert.equal(checkWorkerBody({ action: "me", actor: { user_id: U, view_as_worker_id: 7 } }).status, 400);
});

test("mode lihat/admin: daftar baca tanpa aksi tulis; tulis ber-view_as lewat cek administrator", async () => {
  const { HEART_WORKER_READ_ACTIONS, HEART_WORKER_ACTIONS } = await import("../src/heart/actions.js");
  for (const w of ["send_hearts", "send_today", "send_all", "mark_bot_added", "toggle_pause", "set_status", "adjust_delivery", "set_note", "update_daily_limit", "set_product_status"]) {
    assert.ok(HEART_WORKER_ACTIONS[w], `aksi ${w} ada`);
    assert.equal(HEART_WORKER_READ_ACTIONS.has(w), false, `${w} bukan aksi baca`);
  }
  const src = (await import("node:fs")).readFileSync(new URL("../src/heart/api.js", import.meta.url), "utf8");
  // Mode admin (16/12): aksi tulis ber-view_as hanya lewat resolveViewAsWorker(write) = cek administrator + worker aktif;
  // mode bayangan dicek lebih dulu (menolak semua aksi tulis).
  assert.match(src, /resolveViewAsWorker\(userId, viewAs, \{ write: !isRead \}\)/);
  assert.ok(src.indexOf("shadowRefusesWorker(action, HEART_WORKER_READ_ACTIONS)") < src.indexOf("const viewAs = shape.viewAsWorkerId"));
});
