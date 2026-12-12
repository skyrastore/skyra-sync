// node scripts/test-gopay-notify.mjs — tes parser + handler (tanpa DB/Telegram asli)
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { parseGopayNotif, parseAmountIDR, parseBody, makeGopayNotifyHandler, _resetGuardsForTest, appAllowed } from "../src/gopay-notify.js";
const APP = "GoPay Merchant";

// Parser
assert.equal(parseAmountIDR("Rp 25.000 di Skyra Store"), 25000);
assert.equal(parseAmountIDR("Rp217.652"), 217652);
assert.equal(parseAmountIDR("Rp 1.510.999,00"), 1510999);
assert.equal(parseAmountIDR("Rp 100,50"), null);
const real = { title: "Pembayaran QRIS statis diterima", text: "Rp 25.000 di Skyra Store, Sidoarjo.", app: APP };
assert.deepEqual(parseGopayNotif(real), { kind: "payment", amount: 25000 });
assert.deepEqual(parseGopayNotif({ title: "Pembayaran QRIS dinamis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP }), { kind: "payment", amount: 217652 });
assert.equal(parseGopayNotif({ title: "Pencairan dana berhasil", text: "Rp 500.000 ke rekening BCA", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Refund QRIS diterima", text: "Rp 25.000 di Skyra Store", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Rp 25.000 di Toko Lain, Jakarta.", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Promo GoPay", text: "Cashback Rp 5.000", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "di Skyra Store, Sidoarjo.", app: APP }).kind, "ignore");
// QC 12/12: teks jahat / app lain tidak boleh diproses
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: "WhatsApp" }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: "com.whatsapp" }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo." }).kind, "ignore"); // tanpa app
assert.equal(parseGopayNotif({ title: "Saldo masuk", text: "Top up Rp 50.000 di Skyra Store berhasil", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Uang masuk", text: "Transfer Rp 100.000 dari Budi ke Skyra Store", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima", text: "Hai kak, Rp 217.652 di Skyra Store ya", app: APP }).kind, "ignore");
assert.equal(parseGopayNotif({ title: "Pembayaran QRIS statis diterima oleh", text: "Rp 217.652 di Skyra Store", app: APP }).kind, "ignore");
assert.deepEqual(parseGopayNotif({ title: " Pembayaran QRIS diterima ", text: "Rp 25.000 di Skyra Store.", app: "com.gojek.resto" }), { kind: "payment", amount: 25000 });
assert.equal(parseAmountIDR("Rp 25.000."), 25000);
assert.equal(appAllowed("GoPay Merchant"), true); assert.equal(appAllowed("WhatsApp"), false); assert.equal(appAllowed(""), false);
assert.deepEqual(parseBody("title=a&text=b&app=GoPay%20Merchant", "application/x-www-form-urlencoded"), { title: "a", text: "b", app: "GoPay Merchant", posted_at: "" });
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
function mkDb(rowsPending, rowsDone = [], near = [], fresh = null) {
  const q = (rows) => {
    const b = { select: () => b, eq: () => b, or: () => b, lte: () => { b._near = true; return b; }, in: () => { b._done = true; return b; }, gte: () => b, maybeSingle: async () => ({ data: fresh, error: null }), limit: async () => ({ data: b._near ? near : b._done ? rowsDone : rows, error: null }) };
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
r = await run(mkDb([order]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP });
assert.equal(r.status, 200); assert.equal(r.body.matched, true); assert.deepEqual(r.confirms, ["o1"]);
assert.match(r.alerts[0], /Auto-konfirmasi/);

// duplicate → no second confirm
r = await run(mkDb([order]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP });
assert.equal(r.body.duplicate, true); assert.equal(r.confirms.length, 0);

_resetGuardsForTest();
r = await run(mkDb([]), real);
assert.equal(r.body.matched, false); assert.equal(r.confirms.length, 0); assert.equal(r.alerts.length, 0); // order WA/manual → log saja

// 0 cocok tapi ada order web dengan base ≤ nominal < base+1000 → alert salah nominal
_resetGuardsForTest();
r = await run(mkDb([], [], [{ order_code: "SKY-NEAR", total_idr: 25412, payment_meta: { base_total_idr: 25000, unique_code_idr: 412 } }]), real);
assert.equal(r.confirms.length, 0); assert.match(r.alerts[0], /salah nominal/);

// race: konfirmasi gagal karena sudah paid → tanpa alert
_resetGuardsForTest();
{
  const alerts = []; const h = makeGopayNotifyHandler({ supabase: mkDb([order], [], [], { status: "paid" }), confirmPaid: async () => ({ ok: false, message: "status paid" }), notifyAdmin: async (t) => alerts.push(t), respond });
  await h(fakeReq(JSON.stringify({ title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP }), { "x-skyra-key": "test-secret" }), fakeRes());
  assert.equal(alerts.length, 0); assert.equal(last.body.already, "paid");
}

// chat WA meniru notif → tidak dikonfirmasi
_resetGuardsForTest();
r = await run(mkDb([order]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: "WhatsApp" });
assert.equal(r.confirms.length, 0); assert.equal(r.body.ignored, true); assert.equal(r.alerts.length, 0);

_resetGuardsForTest();
r = await run(mkDb([order, { ...order, id: "o2", order_code: "SKY-B" }]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP });
assert.equal(r.body.matched, false); assert.equal(r.confirms.length, 0); assert.match(r.alerts[0], /ambigu/);

_resetGuardsForTest();
r = await run(mkDb([order]), { title: "Pencairan dana berhasil", text: "Rp 217.652 ke rekening", app: APP });
assert.equal(r.body.ignored, true); assert.equal(r.confirms.length, 0); assert.equal(r.alerts.length, 0);

// nominal beda 1 rupiah → tidak dikonfirmasi
_resetGuardsForTest();
r = await run(mkDb([{ ...order, total_idr: 217653 }]), { title: "Pembayaran QRIS statis diterima", text: "Rp 217.652 di Skyra Store, Sidoarjo.", app: APP });
assert.equal(r.confirms.length, 0);

delete process.env.GOPAY_NOTIFY_SECRET;
_resetGuardsForTest();
r = await run(mkDb([order]), real);
assert.equal(r.status, 503);
console.log("test-gopay-notify: OK");
