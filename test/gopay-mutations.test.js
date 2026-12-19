import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { makeGopayNotifyHandler, _resetGuardsForTest, decideGopayMatch } from "../src/gopay-notify.js";

process.env.GOPAY_NOTIFY_SECRET = "s3cret";
process.env.GOPAY_STORE_NAME = "Skyra Store";

// Stub supabase: query builder yang mengembalikan data dari `orders` sesuai filter kasar.
function makeSupabase(orders, opts = {}) {
  const inserts = [];
  const from = (table) => {
    if (table === "gopay_mutations") {
      // opts.noPostedAt = DB sebelum migrasi 2026121610 (kolom posted_at belum ada).
      const missing = { code: "PGRST204", message: "Could not find the 'posted_at' column of 'gopay_mutations' in the schema cache" };
      const sel = { _eq: [] };
      for (const m of ["select", "gte", "limit"]) sel[m] = () => sel;
      sel.eq = (k, v) => { sel._eq.push([k, v]); return sel; };
      sel.then = (res) => {
        if (opts.noPostedAt) return Promise.resolve({ data: null, error: missing }).then(res);
        const rows = inserts.filter((r) => sel._eq.every(([k, v]) => String(r[k]) === String(v)));
        return Promise.resolve({ data: rows, error: null }).then(res);
      };
      return {
        insert: async (row) => {
          if (opts.noPostedAt && "posted_at" in row) return { error: missing };
          inserts.push(row);
          return { error: null };
        },
        select: () => sel,
      };
    }
    const q = { _f: [] };
    const chain = ["select", "eq", "gte", "lte", "or", "limit", "in", "maybeSingle", "is"];
    for (const m of chain) q[m] = (...a) => { q._f.push([m, a]); return q; };
    q.then = (res) => {
      const eqs = q._f.filter(([m]) => m === "eq").map(([, a]) => a);
      // .is(kolom, null) — pencocokan QRIS sadar keranjang: order tunggal = cart_id is null,
      // tagihan keranjang = cart_index 1 dengan nominal di cart_total_idr.
      const iss = q._f.filter(([m]) => m === "is").map(([, a]) => a);
      const isCartQuery = eqs.some(([k]) => k === "cart_index");
      const ins = q._f.find(([m]) => m === "in");
      let rows = orders.filter((o) => eqs.every(([k, v]) => String(o[k]) === String(v)) && iss.every(([k, v]) => (v === null ? o[k] == null : o[k] === v)));
      if (ins) rows = rows.filter((o) => ins[1][1].includes(o.status));
      else if (q._f.some(([m]) => m === "or")) rows = rows.filter((o) => ["pending_payment", "expired"].includes(o.status));
      const gte = q._f.find(([m]) => m === "gte"); const lte = q._f.find(([m]) => m === "lte");
      if (gte && lte) {
        const col = gte[1][0];
        rows = orders.filter((o) => o.status === "pending_payment" && (isCartQuery ? o.cart_index === 1 : o.cart_id == null) && o[col] >= gte[1][1] && o[col] <= lte[1][1]);
      }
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

function setup(orders, opts = {}) {
  _resetGuardsForTest();
  const sb = makeSupabase(orders, opts);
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

// ── Audit 16/12: order expired tidak dikonfirmasi otomatis ──
test("decideGopayMatch: hanya pending_payment yang dikonfirmasi, tepat 1 kandidat", () => {
  const p = { id: "p", order_code: "P", status: "pending_payment" };
  const e = { id: "e", order_code: "E", status: "expired" };
  assert.deepEqual(decideGopayMatch([]), { action: "none" });
  assert.deepEqual(decideGopayMatch(null), { action: "none" });
  assert.deepEqual(decideGopayMatch([p]), { action: "confirm", order: p });
  assert.deepEqual(decideGopayMatch([e]), { action: "expired_alert", order: e });
  assert.deepEqual(decideGopayMatch([p, e]), { action: "ambiguous" });
  assert.deepEqual(decideGopayMatch([p, { ...p, id: "p2" }]), { action: "ambiguous" });
  assert.deepEqual(decideGopayMatch([{ id: "x", status: "paid" }]), { action: "none" });
});

test("order expired cocok nominal → TIDAK dikonfirmasi, alert berisi kode order + nominal", async () => {
  const { h, sb, alerts, confirmed } = setup([{ id: "e1", order_code: "SKY-20261216-EXP001", status: "expired", total_idr: 45123, payment_method: "qris_gopay", custom_data: {} }]);
  const r = await h(req(notif(45123)), {});
  assert.equal(r.body.matched, false);
  assert.equal(r.body.expired, "SKY-20261216-EXP001");
  assert.deepEqual(confirmed, []);
  assert.equal(sb.inserts.length, 1);
  assert.equal(sb.inserts[0].result, "unmatched");
  assert.deepEqual(sb.inserts[0].candidates, [{ order_code: "SKY-20261216-EXP001", total_idr: 45123, status: "expired" }]);
  const text = alerts.join("\n");
  assert.match(text, /SKY-20261216-EXP001/);
  assert.match(text, /Rp45\.123/);
  assert.match(text, /KEDALUWARSA/);
  assert.match(text, /konfirmasi manual dari panel admin/);
});

test("pending + expired dengan nominal sama → ambigu, tidak ada yang dikonfirmasi", async () => {
  const o = (id, status) => ({ id, order_code: id, status, total_idr: 30007, payment_method: "qris_gopay", custom_data: {} });
  const { h, sb, confirmed } = setup([o("A", "pending_payment"), o("B", "expired")]);
  await h(req(notif(30007)), {});
  assert.deepEqual(confirmed, []);
  assert.equal(sb.inserts[0].result, "ambiguous");
});

// ── Audit 16/12: dedup persisten (nominal + posted_at sudah 'matched') ──
test("notif ulang (posted_at sama) setelah restart → tidak dikonfirmasi lagi", async () => {
  const mk = (id) => ({ id, order_code: id, status: "pending_payment", total_idr: 27015, payment_method: "qris_gopay", custom_data: {} });
  const orders = [mk("O1")];
  const { h, sb, confirmed, alerts } = setup(orders);
  const n = { ...notif(27015), posted_at: "2026-12-16 10:15:03" };
  const r1 = await h(req(n), {});
  assert.equal(r1.body.matched, true);
  assert.equal(sb.inserts[0].posted_at, "2026-12-16 10:15:03");
  // Restart pm2: dedup di memori hilang; order lain dengan nominal sama kini pending.
  _resetGuardsForTest();
  orders[0].status = "paid";
  orders.push(mk("O2"));
  alerts.length = 0;
  const r2 = await h(req(n), {});
  assert.equal(r2.body.matched, false);
  assert.equal(r2.body.duplicate, true);
  assert.equal(r2.body.already, "O1");
  assert.deepEqual(confirmed, ["O1"]);
  assert.equal(sb.inserts[1].result, "already");
  // QC 16/12: tidak dikonfirmasi, tapi admin dikabari karena O2 masih menunggu bayar dengan nominal sama.
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /O2/);
  assert.match(alerts[0], /konfirmasi manual/);
  // posted_at berbeda = pembayaran lain → tetap diproses.
  _resetGuardsForTest();
  const r3 = await h(req({ ...n, posted_at: "2026-12-16 11:40:00" }), {});
  assert.equal(r3.body.matched, true);
  assert.deepEqual(confirmed, ["O1", "O2"]);
});

test("kolom posted_at belum ada (migrasi belum di-apply) → tetap konfirmasi & tetap tercatat", async () => {
  const { h, sb, confirmed } = setup([{ id: "o9", order_code: "SKY-9", status: "pending_payment", total_idr: 18004, payment_method: "qris_gopay", custom_data: {} }], { noPostedAt: true });
  const r = await h(req({ ...notif(18004), posted_at: "2026-12-16 09:00:00" }), {});
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, ["o9"]);
  assert.equal(sb.inserts.length, 1);
  assert.equal(sb.inserts[0].result, "matched");
  assert.equal("posted_at" in sb.inserts[0], false);
});
