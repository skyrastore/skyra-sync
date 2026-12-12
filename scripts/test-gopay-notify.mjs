// node scripts/test-gopay-notify.mjs — tes parser + handler (tanpa DB/Telegram asli)
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { parseGopayNotif, parseAmountIDR, parseBody, makeGopayNotifyHandler, _resetGuardsForTest } from "../src/gopay-notify.js";

// Parser
assert.equal(parseAmountIDR("Rp 25.000 di Skyra Store"), 25000);
assert.equal(parseAmountIDR("Rp217.652"), 217652);
assert.equal(parseAmountIDR("Rp 1.510.999,00"), 1510999);
assert.equal(parseAmountIDR("Rp 100,50"), null);
const real = { title: "Pembayaran QRIS statis diterima", text: "Rp 25.000 di Skyra Store, Sidoarjo." };
assert.deepEqual(parseGopayNotif(real), { kind: "payment", amount: 25000 });
assert.deepEqual(parseGopayNotif({ title: "Pembayaran QRIS dinamis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." }), { kind: "payment", amount: 217652 });
assert.equal(parseGopayNotif({ title: "Pencairan dana berhasil", text: "Rp 500.000 ke rekening BCA" }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Refund QRIS diterima", text: "Rp 25.000 di Skyra Store" }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Rp 25.000 di Toko Lain, Jakarta." }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Promo GoPay", text: "Cashback Rp 5.000" }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "di Skyra Store, Sidoarjo." }).kind, "unparsed");
assert.deepEqual(parseBody("title=a&text=b", "application/x-www-form-urlencoded"), { title: "a", text: "b", app: "", posted_at: "" });
assert.equal(parseBody('{"notification_title":"x","notification":"y"}', "application/json").text, "y");

// Handler
process.env.GOPAY_NOTIFY_SECRET = "test-secret";
function fakeReq(body, headers = {}) {
  const r = new EventEmitter();
  r.headers = { "content-type": "application/json", ...headers };
  setImmediate(() => { r.emit("data", Buffer.from(body)); r.emit("end"); });
  return r;
}
function fakeRes() { return {}; }
let last; const respond = (_res, status, body) => { last = { status, body }; };
function mkDb(rowsPending, rowsDone = []) {
  const q = (rows) => {
    const b = { select: () => b, eq: () => b, or: () => b, in: () => { b._done = true; return b; }, gte: () => b, limit: async () => ({ data: b._done ? rowsDone : rows, error: null }) };
    return b;
  };
  return { from: () => q(rowsPending) };
}
async function run(db, body, key = "test-secret") {
  const alerts = []; const confirms = [];
  const h = makeGopayNotifyHandler({ supabase: db, confirmPaid: async (id) => { confirms.push(id); return { ok: true }; }, notifyAdmin: async (t) => alerts.push(t), respond });
  await h(fakeReq(JSON.stringify(body), { "x-skyra-key": key }), fakeRes());
  return { ...last, alerts, confirms };
}
const order = { id: "o1", order_code: "SKY-20261212-AAAAAA", status: "pending_payment", total_idr: 217652, custom_data: { buyer_name: "Zizi" } };

_resetGuardsForTest();
let r = await run(mkDb([order]), real, "wrong");
assert.equal(r.status, 401); assert.equal(r.confirms.length, 0);

_resetGuardsForTest();
r = await run(mkDb([order]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." });
assert.equal(r.status, 200); assert.equal(r.body.matched, true); assert.deepEqual(r.confirms, ["o1"]);
assert.match(r.alerts[0], /Auto-konfirmasi/);

// duplicate → no second confirm
r = await run(mkDb([order]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." });
assert.equal(r.body.duplicate, true); assert.equal(r.confirms.length, 0);

_resetGuardsForTest();
r = await run(mkDb([]), real);
assert.equal(r.body.matched, false); assert.equal(r.confirms.length, 0); assert.match(r.alerts[0], /tidak cocok/);

_resetGuardsForTest();
r = await run(mkDb([order, { ...order, id: "o2", order_code: "SKY-B" }]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." });
assert.equal(r.body.matched, false); assert.equal(r.confirms.length, 0); assert.match(r.alerts[0], /ambigu/);

_resetGuardsForTest();
r = await run(mkDb([order]), { title: "Pencairan dana berhasil", text: "Rp 217.652 ke rekening" });
assert.equal(r.body.ignored, true); assert.equal(r.confirms.length, 0); assert.equal(r.alerts.length, 0);

// nominal beda 1 rupiah → tidak dikonfirmasi
_resetGuardsForTest();
r = await run(mkDb([{ ...order, total_idr: 217653 }]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." });
assert.equal(r.confirms.length, 0);

delete process.env.GOPAY_NOTIFY_SECRET;
_resetGuardsForTest();
r = await run(mkDb([order]), real);
assert.equal(r.status, 503);
console.log("test-gopay-notify: OK");
