// Audit 16/12: order Saldo yang saldonya sudah terpotong tapi masih pending_payment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";
import {
  decideWalletRecovery,
  recoverStuckWalletOrders,
  walletSpendState,
  _resetWalletRecoveryForTest,
  WALLET_STUCK_MIN_AGE_MS,
} from "../src/wallet-recovery.js";

const U = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const O = "11111111-1111-4111-8111-111111111111";
const order = { id: O, order_code: "SKY-20261216-WAL001", user_id: U, total_idr: 50000 };
const spend = (over = {}) => ({ id: "t1", user_id: U, tx_type: "spend", amount_idr: -50000, related_order_id: O, description: "Order SKY-20261216-WAL001", ...over });

test("decideWalletRecovery: tanpa potongan → none", () => {
  assert.deepEqual(decideWalletRecovery(order, []), { action: "none" });
  assert.deepEqual(decideWalletRecovery(order, [spend({ related_order_id: "lain" })]), { action: "none" });
  assert.deepEqual(decideWalletRecovery(order, [{ ...spend(), tx_type: "topup" }]), { action: "none" });
});

test("decideWalletRecovery: 1 potongan pas, tanpa refund → confirm", () => {
  assert.deepEqual(decideWalletRecovery(order, [spend()]), { action: "confirm" });
  assert.deepEqual(decideWalletRecovery({ ...order, total_idr: "50000" }, [spend({ amount_idr: "-50000" })]), { action: "confirm" });
});

test("decideWalletRecovery: kasus tidak jelas aman → alert_only", () => {
  const refundWeb = { id: "t2", user_id: U, tx_type: "refund", amount_idr: 50000, related_order_id: null, description: "Refund: order SKY-20261216-WAL001 could not be saved" };
  assert.equal(decideWalletRecovery(order, [spend(), refundWeb]).action, "alert_only");
  assert.equal(decideWalletRecovery(order, [spend(), { id: "t3", tx_type: "refund_wallet", related_order_id: O }]).action, "alert_only");
  assert.equal(decideWalletRecovery(order, [spend(), spend({ id: "t4" })]).action, "alert_only");
  assert.equal(decideWalletRecovery(order, [spend({ amount_idr: -49000 })]).action, "alert_only");
  assert.equal(decideWalletRecovery(order, [spend({ user_id: "orang-lain" })]).action, "alert_only");
  assert.equal(decideWalletRecovery({ ...order, user_id: null }, [spend()]).action, "alert_only");
  // Refund untuk order LAIN tidak menghalangi.
  const other = { id: "t5", user_id: U, tx_type: "refund", related_order_id: null, description: "Refund: order SKY-20261216-ZZZ999 could not be saved" };
  assert.deepEqual(decideWalletRecovery(order, [spend(), other]), { action: "confirm" });
});

// fake-db tidak punya lt/gte → tambahkan seperlunya untuk modul ini.
function db(tables) {
  const d = makeDb(tables);
  const from = d.from;
  d.from = (name) => {
    const q = from(name);
    q.lt = (c, v) => addFilter(q, (r) => String(r[c]) < String(v));
    q.gte = (c, v) => addFilter(q, (r) => String(r[c]) >= String(v));
    return q;
  };
  return d;
}
// Filter tambahan lewat run() yang dibungkus (fake-db menyimpan filter di closure).
function addFilter(q, fn) {
  const run = q.run;
  q.run = () => {
    const r = run();
    return { ...r, data: (r.data || []).filter(fn) };
  };
  return q;
}

const NOW = Date.parse("2026-12-16T12:00:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
const row = (over = {}) => ({ ...order, status: "pending_payment", payment_method: "wallet", created_at: ago(10 * 60_000), ...over });

function setup(orders, txs, confirmResult = { ok: true }) {
  _resetWalletRecoveryForTest();
  const d = db({ orders, wallet_tx: txs });
  const alerts = [];
  const confirmed = [];
  const deps = {
    supabase: d,
    now: NOW,
    notifyAdmin: async (text, _extra, meta) => { alerts.push({ text, meta }); },
    confirmPaid: async (id, extra, actor) => { confirmed.push({ id, extra, actor }); return confirmResult; },
  };
  return { d, alerts, confirmed, deps };
}

test("recover: saldo terpotong + masih pending > 5 menit → alert + confirm_paid (metode tetap wallet)", async () => {
  const { alerts, confirmed, deps } = setup([row()], [spend({ created_at: ago(10 * 60_000) })]);
  const r = await recoverStuckWalletOrders(deps);
  assert.deepEqual(r, { checked: 1, confirmed: 1, alertOnly: 0 });
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].id, O);
  assert.deepEqual(confirmed[0].extra, { keep_payment_method: true });
  assert.equal(confirmed[0].actor.source, "wallet_recovery");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /Saldo terpotong tapi order masih menunggu bayar: <code>SKY-20261216-WAL001<\/code>/);
  assert.match(alerts[0].text, /Rp50\.000/);
  assert.equal(alerts[0].meta.orderCode, "SKY-20261216-WAL001");
});

test("recover: order wallet pending TANPA potongan → tidak disentuh", async () => {
  const { alerts, confirmed, deps } = setup([row()], []);
  const r = await recoverStuckWalletOrders(deps);
  assert.deepEqual(r, { checked: 1, confirmed: 0, alertOnly: 0 });
  assert.equal(confirmed.length, 0);
  assert.equal(alerts.length, 0);
});

test("recover: order < 5 menit, bukan wallet, atau bukan pending → dilewati", async () => {
  const young = row({ id: "y", created_at: ago(WALLET_STUCK_MIN_AGE_MS - 1000) });
  const qris = row({ id: "q", payment_method: "qris_gopay" });
  const paid = row({ id: "p", status: "paid" });
  const txs = ["y", "q", "p"].map((id) => spend({ id: "t" + id, related_order_id: id }));
  const { alerts, confirmed, deps } = setup([young, qris, paid], txs);
  const r = await recoverStuckWalletOrders(deps);
  assert.equal(r.checked, 0);
  assert.equal(confirmed.length, 0);
  assert.equal(alerts.length, 0);
});

test("recover: sudah ada refund otomatis web → hanya peringatan, tidak ditandai paid", async () => {
  const refund = { id: "t2", user_id: U, tx_type: "refund", amount_idr: 50000, related_order_id: null, description: "Refund: order SKY-20261216-WAL001 could not be saved", created_at: ago(9 * 60_000) };
  const { alerts, confirmed, deps } = setup([row()], [spend({ created_at: ago(10 * 60_000) }), refund]);
  const r = await recoverStuckWalletOrders(deps);
  assert.deepEqual(r, { checked: 1, confirmed: 0, alertOnly: 1 });
  assert.equal(confirmed.length, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /TIDAK ditandai otomatis/);
});

test("recover: confirm_paid menolak → peringatan cek manual, sekali saja per order", async () => {
  const { alerts, confirmed, deps } = setup([row()], [spend({ created_at: ago(10 * 60_000) })], { ok: false, message: "Tidak bisa dikonfirmasi" });
  await recoverStuckWalletOrders(deps);
  await recoverStuckWalletOrders(deps);
  assert.equal(confirmed.length, 2, "dicoba lagi tiap putaran");
  assert.equal(alerts.length, 1, "peringatan tidak diulang");
  assert.match(alerts[0].text, /Gagal ditandai sudah dibayar otomatis \(Tidak bisa dikonfirmasi\)/);
});

test("walletSpendState: spent / none / unknown (untuk expirer)", async () => {
  const { d } = setup([row()], [spend({ created_at: ago(10 * 60_000) })]);
  assert.equal(await walletSpendState(row(), { supabase: d }), "spent");
  assert.equal(await walletSpendState(row({ id: "lain" }), { supabase: d }), "none");
  const broken = { from: () => { const q = { select: () => q, eq: () => q, limit: () => Promise.resolve({ data: null, error: { message: "db down" } }) }; return q; } };
  assert.equal(await walletSpendState(row(), { supabase: broken }), "unknown");
});
