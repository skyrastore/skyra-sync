// Joki Tahap A (QC) — order Joki tidak ke ORDER WEB & tidak pernah fulfillOrder.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

process.env.APPS_SCRIPT_URL ||= "http://localhost:1/never";
process.env.APPS_SCRIPT_SECRET ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const ID = "11111111-1111-4111-8111-111111111111";
const db = makeDb({ orders: [{ id: ID, order_code: "SKY-J-1", status: "paid", supplier: "joki-sky", game_slug: "joki-sky", custom_data: {}, fulfill_log: [] }] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  throw new Error("jaringan tidak boleh dipanggil");
};

const { pushOrderToSheet, shouldPushOrderToSheet } = await import("../src/sheet-sync.js");
const { fulfillOrder } = await import("../src/fulfill.js");

test("order Joki tidak ditulis ke ORDER WEB", async () => {
  assert.equal(shouldPushOrderToSheet({ supplier: "joki-sky", game_slug: "joki-sky" }), false);
  assert.equal(shouldPushOrderToSheet({ supplier: "manual", game_slug: "joki-sky" }), false);
  assert.equal(shouldPushOrderToSheet({ supplier: "uniplay", game_slug: "roblox-username" }), true);
  assert.deepEqual(await pushOrderToSheet({ order_code: "JKS-1", supplier: "joki-sky", game_slug: "joki-sky" }), { success: true, skipped: "joki" });
  // hanya id (objek tipis) → dibaca ulang dari DB → tetap dilewati
  assert.deepEqual(await pushOrderToSheet({ id: ID }), { success: true, skipped: "joki" });
  assert.deepEqual(calls, []);
});

test("fulfillOrder tidak pernah memproses order Joki (antre manual, status tetap paid)", async () => {
  const r = await fulfillOrder(ID);
  assert.equal(r.success, true);
  assert.equal(r.manual, true);
  assert.equal(db.tables.orders[0].status, "paid");
  assert.deepEqual(calls, []);
});
