import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { makeGopayNotifyHandler, _resetGuardsForTest } from "../src/gopay-notify.js";

process.env.GOPAY_NOTIFY_SECRET = "s3cret";
process.env.GOPAY_STORE_NAME = "Skyra Store";

// Stub supabase: query builder yang mengembalikan data dari `orders` sesuai filter kasar.
function makeSupabase(orders) {
  const inserts = [];
  const from = (table) => {
    if (table === "gopay_mutations") return { insert: async (row) => { inserts.push(row); return { error: null }; } };
    const q = { _f: [] };
    const chain = ["select", "eq", "gte", "lte", "or", "limit", "in", "maybeSingle"];
    for (const m of chain) q[m] = (...a) => { q._f.push([m, a]); return q; };
    q.then = (res) => {
      const eqs = q._f.filter(([m]) => m === "eq").map(([, a]) => a);
      const ins = q._f.find(([m]) => m === "in");
      let rows = orders.filter((o) => eqs.every(([k, v]) => String(o[k]) === String(v)));
      if (ins) rows = rows.filter((o) => ins[1][1].includes(o.status));
      else if (q._f.some(([m]) => m === "or")) rows = rows.filter((o) => ["pending_payment", "expired"].includes(o.status));
      const gte = q._f.find(([m]) => m === "gte"); const lte = q._f.find(([m]) => m === "lte");
      if (gte && lte) rows = orders.filter((o) => o.status === "pending_payment" && o.total_idr >= gte[1][1] && o.total_idr <= lte[1][1]);
      return Promise.resolve({ data: rows, error: null }).then(res);
    };
    return q;
  };
  return { from, inserts };
}

function req(body) {
  const r = Readable.from([Buffer.from(JSON.stringify(body))]);
  r.headers = { "x-skyra-key": "s3cret", "content-type": "application/json" };
  return r;
}
const notif = (amount) => ({ title: "Pembayaran QRIS diterima", text: `Rp${amount.toLocaleString("id-ID")} di Skyra Store`, app: "GoPay Merchant", posted_at: String(Math.random()) });

function setup(orders) {
  _resetGuardsForTest();
  const sb = makeSupabase(orders);
  const alerts = [];
  const confirmed = [];
  const h = makeGopayNotifyHandler({
    supabase: sb,
    confirmPaid: async (id) => { confirmed.push(id); return { ok: true }; },
    notifyAdmin: async (t) => alerts.push(t),
    respond: (_res, status, body) => ({ status, body }),
  });
  return { h, sb, alerts, confirmed };
}

test("uang masuk tanpa order cocok → dicatat 'unmatched' + peringatan ke panel", async () => {
  const { h, sb, alerts } = setup([]);
  const r = await h(req(notif(50000)), {});
  assert.equal(r.body.matched, false);
  assert.equal(sb.inserts.length, 1);
  assert.equal(sb.inserts[0].result, "unmatched");
  assert.equal(sb.inserts[0].amount_idr, 50000);
  assert.match(alerts.join("\n"), /Mutasi GoPay/);
});

test("cocok persis → konfirmasi + dicatat 'matched'", async () => {
  const { h, sb, confirmed } = setup([{ id: "o1", order_code: "SKY-1", status: "pending_payment", total_idr: 35052, payment_method: "qris_gopay", custom_data: {} }]);
  const r = await h(req(notif(35052)), {});
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, ["o1"]);
  assert.equal(sb.inserts[0].result, "matched");
  assert.equal(sb.inserts[0].order_code, "SKY-1");
});

test("dua order nominal sama → 'ambiguous' dicatat dengan kandidat", async () => {
  const o = (id) => ({ id, order_code: id, status: "pending_payment", total_idr: 20000, payment_method: "qris_gopay", custom_data: {} });
  const { h, sb, confirmed } = setup([o("A"), o("B")]);
  await h(req(notif(20000)), {});
  assert.equal(confirmed.length, 0);
  assert.equal(sb.inserts[0].result, "ambiguous");
  assert.equal(sb.inserts[0].candidates.length, 2);
});

test("gagal mencatat tidak menghentikan konfirmasi", async () => {
  const { h, sb, confirmed } = setup([{ id: "o2", order_code: "SKY-2", status: "pending_payment", total_idr: 10001, payment_method: "qris_gopay", custom_data: {} }]);
  const orig = sb.from;
  sb.from = (t) => (t === "gopay_mutations" ? { insert: async () => { throw new Error("db down"); } } : orig(t));
  const r = await h(req(notif(10001)), {});
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, ["o2"]);
});
