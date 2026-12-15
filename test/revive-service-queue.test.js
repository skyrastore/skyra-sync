// Order Heart/Joki batal lalu tetap dibayar → antrean kembali "waiting" (tidak menggantung tanpa worker).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({
  heart_orders: [{ order_id: "o1", queue_status: "cancelled" }, { order_id: "o2", queue_status: "done" }],
  jsky_orders: [{ order_id: "o3", queue_status: "cancelled" }],
});
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const { reviveServiceQueue } = await import("../src/revive-service-queue.js");

test("reviveServiceQueue: hanya baris cancelled milik order itu yang kembali waiting", async () => {
  await reviveServiceQueue("o1", db);
  await reviveServiceQueue("o2", db);
  await reviveServiceQueue("o3", db);
  assert.equal(db.tables.heart_orders[0].queue_status, "waiting");
  assert.equal(db.tables.heart_orders[1].queue_status, "done", "order selesai tidak disentuh");
  assert.equal(db.tables.jsky_orders[0].queue_status, "waiting");
});
