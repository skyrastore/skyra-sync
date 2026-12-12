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
