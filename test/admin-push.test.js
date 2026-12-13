import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

const db = makeDb({ orders: [], admin_push_subscriptions: [] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
const { pushPaidOnce, buildPaidPayload, sendTestPush } = await import("../src/admin-push.js");

const order = { id: "o1", order_code: "SKY-20261212-9097D5", game_name: "CapCut Pro", product_name: "Member 7 Days", total_idr: 15224, payment_method: "qris_gopay", admin_push_sent_at: null };

test("payload: code, product, total — no modal/laba", () => {
  const p = buildPaidPayload({ ...order, custom_data: { modal_idr: 1, laba: 2 } });
  assert.match(p.title, /9097D5/);
  assert.match(p.body, /CapCut Pro — Member 7 Days/);
  assert.match(p.body, /Rp15\.224/);
  assert.equal(p.url, "/admin/order?code=SKY-20261212-9097D5");
  assert.doesNotMatch(JSON.stringify(p), /modal|laba/i);
});

test("sends once per order; 410 removes subscription", async () => {
  db.tables.orders.push({ ...order });
  db.tables.admin_push_subscriptions.push(
    { id: "s1", endpoint: "https://push/a", p256dh: "k", auth: "a" },
    { id: "s2", endpoint: "https://push/gone", p256dh: "k", auth: "a" },
  );
  const sent = [];
  const send = async (sub) => {
    if (sub.endpoint.endsWith("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
    sent.push(sub.endpoint);
  };
  const r1 = await pushPaidOnce(order, { force: true, send });
  assert.equal(r1.sent, 1);
  assert.equal(r1.removed, 1);
  assert.equal(db.tables.admin_push_subscriptions.length, 1);
  const r2 = await pushPaidOnce(order, { force: true, send });
  assert.equal(r2.skipped, "already");
  assert.equal(sent.length, 1);
});

test("without VAPID env push is skipped silently", async () => {
  delete process.env.VAPID_PUBLIC_KEY;
  const r = await pushPaidOnce({ ...order, id: "o2" });
  assert.equal(r.skipped, "no-vapid");
  const t = await sendTestPush();
  assert.equal(t.skipped, "no-vapid");
});
