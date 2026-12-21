import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import {
  parseUsdCents,
  parsePaypalNotif,
  billFromRow,
  decidePaypalMatch,
  dedupKey,
  makePaypalNotifyHandler,
  _resetPaypalGuardsForTest,
} from "../src/paypal-notify.js";

process.env.PAYPAL_NOTIFY_SECRET = "s3cret";

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

// ── Parser ──
test("parseUsdCents: format ID, EN, dan pemisah ribuan", () => {
  assert.equal(parseUsdCents("Anda menerima $15,03 USD"), 1503);
  assert.equal(parseUsdCents("You received $15.03 USD"), 1503);
  assert.equal(parseUsdCents("$1.234,50 USD"), 123450);
  assert.equal(parseUsdCents("$1,234.50 USD"), 123450);
  assert.equal(parseUsdCents("$1.234 USD"), 123400);
  assert.equal(parseUsdCents("$1,234 USD"), 123400);
  assert.equal(parseUsdCents("$15 USD"), 1500);
  assert.equal(parseUsdCents("$12.345.678,90"), 1234567890);
  assert.equal(parseUsdCents("$1.234.50"), null);
  assert.equal(parseUsdCents("$1,2,3"), null);
  assert.equal(parseUsdCents("$0,00"), null);
  assert.equal(parseUsdCents("Rp15.000"), null);
});

test("parsePaypalNotif: notif uang masuk asli (ID + EN)", () => {
  assert.deepEqual(parsePaypalNotif({ title: "Anda menerima $15,03 USD", text: "dari Budi Santoso", app: "PayPal" }), { kind: "payment", cents: 1503, sender: "Budi Santoso" });
  assert.deepEqual(parsePaypalNotif({ title: "You received $1,234.50 USD", text: "from Jane Doe.", app: "com.paypal.android.p2pmobile" }), { kind: "payment", cents: 123450, sender: "Jane Doe" });
  // Judul + teks digabung oleh MacroDroid
  assert.deepEqual(parsePaypalNotif({ title: "", text: "Anda menerima $5,00 USD\ndari Ani", app: "PayPal" }), { kind: "payment", cents: 500, sender: "Ani" });
});

test("parsePaypalNotif: selain uang masuk dari aplikasi PayPal diabaikan", () => {
  assert.equal(parsePaypalNotif({ title: "Anda menerima $15,03 USD", text: "dari X", app: "WhatsApp" }).kind, "ignore");
  assert.equal(parsePaypalNotif({ title: "Anda mengirim $15,03 USD", text: "ke X", app: "PayPal" }).kind, "ignore");
  assert.equal(parsePaypalNotif({ title: "Promo PayPal", text: "Dapatkan cashback", app: "PayPal" }).kind, "ignore");
  assert.equal(parsePaypalNotif({ title: "", text: "", app: "PayPal" }).kind, "ignore");
  // Mata uang lain / nominal tak terbaca → unparsed (owner dapat alert, tidak dikonfirmasi)
  assert.equal(parsePaypalNotif({ title: "You received $10.00 AUD", text: "from X", app: "PayPal" }).kind, "unparsed");
  assert.equal(parsePaypalNotif({ title: "Anda menerima €10,00 EUR", text: "dari X", app: "PayPal" }).kind, "unparsed");
});

// ── Tagihan & keputusan ──
const single = (id, usd, extra = {}) => ({ id, order_code: id, status: "pending_payment", created_at: ago(5), paid_at: null, cart_id: null, payment_meta: { usd_total: usd }, ...extra });
const cartAnchor = (id, cartUsd, rowUsd, extra = {}) => ({
  id, order_code: id, status: "pending_payment", created_at: ago(5), paid_at: null, cart_id: id, cart_index: 1, cart_size: 3, cart_code: "CART-" + id,
  payment_meta: { usd_total: rowUsd, cart: { usd_total: cartUsd } }, ...extra,
});

test("billFromRow: keranjang memakai total keranjang, bukan bagian baris", () => {
  assert.equal(billFromRow(cartAnchor("C1", 30.06, 10.02)).cents, 3006);
  assert.equal(billFromRow(cartAnchor("C1", 30.06, 10.02)).cart_lines, 3);
  assert.equal(billFromRow(single("S1", 15.03)).cents, 1503);
  assert.equal(billFromRow(single("S2", null)).cents, null);
});

test("decidePaypalMatch: tepat 1 / ambigu / kedaluwarsa / sudah dibayar", () => {
  const b = (rows) => rows.map(billFromRow);
  assert.equal(decidePaypalMatch(b([single("A", 15.03), single("B", 20)]), 1503, "k", NOW).action, "confirm");
  assert.equal(decidePaypalMatch(b([single("A", 15.03), single("B", 15.03)]), 1503, "k", NOW).action, "ambiguous");
  // Pending tapi lewat 24 jam (expirer belum jalan) → tidak dikonfirmasi
  const old = decidePaypalMatch(b([single("A", 15.03, { created_at: ago(25 * 60) })]), 1503, "k", NOW);
  assert.equal(old.action, "none");
  const exp = decidePaypalMatch(b([single("A", 15.03, { status: "expired" })]), 1503, "k", NOW);
  assert.equal(exp.action, "none");
  assert.deepEqual(exp.candidates.map((o) => o.order_code), ["A"]);
  assert.equal(decidePaypalMatch(b([single("A", 15.03, { status: "paid", paid_at: ago(3) })]), 1503, "k", NOW).action, "already");
  // Kandidat dekat (±$1) disebut di alert
  const near = decidePaypalMatch(b([single("A", 15.5)]), 1503, "k", NOW);
  assert.equal(near.action, "none");
  assert.deepEqual(near.candidates.map((o) => o.order_code), ["A"]);
  // Kunci notif sudah tersimpan di order → duplikat
  const dup = decidePaypalMatch(b([single("A", 15.03, { status: "paid", paid_at: ago(1), payment_meta: { usd_total: 15.03, paypal_notify: { key: "k" } } })]), 1503, "k", NOW);
  assert.equal(dup.action, "duplicate");
});

test("dedupKey: pengirim tidak peka huruf besar, waktu ikut dihitung", () => {
  assert.equal(dedupKey(1503, "Budi", "t1"), dedupKey(1503, "budi", "t1"));
  assert.notEqual(dedupKey(1503, "Budi", "t1"), dedupKey(1503, "Budi", "t2"));
  assert.notEqual(dedupKey(1503, "Budi", "t1"), dedupKey(1504, "Budi", "t1"));
});

// ── Handler ──
function req(body, key = "s3cret") {
  const r = Readable.from([Buffer.from(JSON.stringify(body))]);
  r.headers = { "x-skyra-key": key, "content-type": "application/json" };
  return r;
}
const notif = (usd, sender = "Budi", posted_at = String(Math.random())) => ({ title: `Anda menerima $${usd} USD`, text: `dari ${sender}`, app: "PayPal", posted_at });

function setup(rows, { confirmOk = true } = {}) {
  _resetPaypalGuardsForTest();
  const state = rows.map((r) => ({ ...r }));
  const alerts = [];
  const confirmed = [];
  const store = {
    loadBills: async () => state.map(billFromRow),
    markNotified: async (id, mark) => {
      const o = state.find((r) => r.id === id);
      o.payment_meta = { ...o.payment_meta, paypal_notify: mark };
    },
  };
  const h = makePaypalNotifyHandler({
    store,
    confirmPaid: async (id, actor) => {
      confirmed.push([id, actor.source]);
      if (!confirmOk) return { ok: false, message: "status berubah" };
      const o = state.find((r) => r.id === id);
      o.status = "paid";
      o.paid_at = new Date().toISOString();
      return { ok: true };
    },
    notifyAdmin: async (t) => alerts.push(t),
    respond: (_res, status, body) => ({ status, body }),
  });
  return { h, state, alerts, confirmed };
}

test("handler: tanpa secret → 503, kunci salah → 401", async () => {
  const { h } = setup([]);
  assert.equal((await h(req(notif("15,03")), {})).status, 200);
  _resetPaypalGuardsForTest();
  assert.equal((await h(req(notif("15,03"), "salah"), {})).status, 401);
  const saved = process.env.PAYPAL_NOTIFY_SECRET;
  delete process.env.PAYPAL_NOTIFY_SECRET;
  try {
    assert.equal((await h(req(notif("15,03")), {})).status, 503);
  } finally {
    process.env.PAYPAL_NOTIFY_SECRET = saved;
  }
});

test("handler: tepat 1 cocok → konfirmasi lewat confirm_paid + kunci disimpan", async () => {
  const { h, state, alerts, confirmed } = setup([single("SKY-1", 15.03), single("SKY-2", 9.99)]);
  const r = await h(req(notif("15,03", "Budi Santoso")), {});
  assert.equal(r.body.matched, true);
  assert.equal(r.body.order_code, "SKY-1");
  assert.deepEqual(confirmed, [["SKY-1", "auto_paypal"]]);
  assert.ok(state[0].payment_meta.paypal_notify.key);
  assert.equal(state[0].payment_meta.paypal_notify.sender, "Budi Santoso");
  assert.match(alerts.join("\n"), /Auto-konfirmasi PayPal <b>\$15\.03<\/b> dari <b>Budi Santoso<\/b>/);
});

test("handler: notif sama dua kali → diproses sekali (memori & persisten)", async () => {
  const { h, confirmed } = setup([single("SKY-1", 15.03), single("SKY-9", 15.03, { created_at: ago(200 * 60), status: "expired" })]);
  const n = notif("15,03", "Budi", "2026-12-21 10:00");
  assert.equal((await h(req(n), {})).body.matched, true);
  const again = await h(req(n), {});
  assert.equal(again.body.duplicate, true);
  // Setelah restart (memori kosong): kunci di payment_meta mencegah proses ulang
  _resetPaypalGuardsForTest();
  const afterRestart = await h(req(n), {});
  assert.equal(afterRestart.body.duplicate, true);
  assert.equal(confirmed.length, 1);
});

test("handler: kiriman ulang tapi ada order lain nominal sama → tidak dikonfirmasi, owner diberi tahu", async () => {
  const { h, state, alerts, confirmed } = setup([single("SKY-1", 15.03)]);
  const n = notif("15,03", "Budi", "t-fixed");
  await h(req(n), {});
  state.push(single("SKY-2", 15.03));
  _resetPaypalGuardsForTest();
  const r = await h(req(n), {});
  assert.equal(r.body.duplicate, true);
  assert.equal(confirmed.length, 1);
  assert.match(alerts.at(-1), /SKY-2/);
});

test("handler: dua order nominal sama → tidak ada aksi, alert berisi kandidat & pengirim", async () => {
  const { h, alerts, confirmed } = setup([single("SKY-A", 15.03), single("SKY-B", 15.03)]);
  const r = await h(req(notif("15,03", "Ani")), {});
  assert.equal(r.body.matched, false);
  assert.equal(confirmed.length, 0);
  assert.match(alerts[0], /SKY-A/);
  assert.match(alerts[0], /SKY-B/);
  assert.match(alerts[0], /Ani/);
  assert.match(alerts[0], /\$15\.03/);
});

test("handler: tidak ada yang cocok → tidak ada aksi, alert ke owner", async () => {
  const { h, alerts, confirmed } = setup([single("SKY-A", 15.5)]);
  const r = await h(req(notif("15,03")), {});
  assert.equal(r.body.matched, false);
  assert.equal(confirmed.length, 0);
  assert.match(alerts[0], /tidak cocok persis/);
  assert.match(alerts[0], /SKY-A/);
});

test("handler: order kedaluwarsa nominal sama → tidak dikonfirmasi otomatis", async () => {
  const { h, alerts, confirmed } = setup([single("SKY-OLD", 15.03, { status: "expired" })]);
  await h(req(notif("15,03")), {});
  assert.equal(confirmed.length, 0);
  assert.match(alerts[0], /SKY-OLD/);
});

test("handler: keranjang dicocokkan ke total keranjang (baris pertama)", async () => {
  const { h, confirmed } = setup([cartAnchor("CART-ROW1", 30.06, 10.02)]);
  // Bagian satu baris tidak boleh cocok
  _resetPaypalGuardsForTest();
  assert.equal((await h(req(notif("10,02")), {})).body.matched, false);
  const r = await h(req(notif("30,06")), {});
  assert.equal(r.body.matched, true);
  assert.deepEqual(confirmed, [["CART-ROW1", "auto_paypal"]]);
});

test("handler: konfirmasi gagal → alert, kunci tidak disimpan", async () => {
  const { h, state, alerts } = setup([single("SKY-1", 15.03)], { confirmOk: false });
  const r = await h(req(notif("15,03")), {});
  assert.equal(r.body.ok, false);
  assert.equal(state[0].payment_meta.paypal_notify, undefined);
  assert.match(alerts[0], /gagal dikonfirmasi/);
});

test("handler: notif bukan uang masuk diabaikan tanpa alert", async () => {
  const { h, alerts } = setup([single("SKY-1", 15.03)]);
  const r = await h(req({ title: "Anda mengirim $15,03 USD", text: "ke Toko", app: "PayPal" }), {});
  assert.equal(r.body.ignored, true);
  assert.equal(alerts.length, 0);
});

// ── QC 21/12: non-payment wording, repeat after payment, top-up clash ──
import { parsePaypalNotif as _p, decidePaypalMatch as _d } from "../src/paypal-notify.js";
import _test from "node:test";
import _assert from "node:assert/strict";
_test("QC: requests, refunds and holds are never a payment", () => {
  for (const title of [
    "You received a payment request for $15.03 USD",
    "Anda menerima permintaan uang $15,03 USD",
    "Anda menerima pengembalian dana $15,03 USD",
    "You received a refund of $15.03 USD",
    "Anda menerima $15,03 USD (ditahan)",
  ]) _assert.notEqual(_p({ title, text: "dari X", app: "PayPal" }).kind, "payment", title);
  _assert.notEqual(_p({ title: "You received A$20.00", text: "from X", app: "PayPal" }).kind, "payment");
  _assert.equal(_p({ title: "Anda menerima $15,03 USD", text: "dari X", app: "PayPal" }).kind, "payment");
});
_test("QC: a same-amount order paid moments ago makes a new match ambiguous", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const bills = [
    { id: 1, order_code: "A", status: "paid", cents: 1503, paid_at: new Date(now - 60_000).toISOString(), created_at: new Date(now - 600_000).toISOString() },
    { id: 2, order_code: "B", status: "pending_payment", cents: 1503, created_at: new Date(now - 120_000).toISOString() },
  ];
  _assert.equal(_d(bills, 1503, "k", now).action, "ambiguous");
});
_test("QC: a pending PayPal top-up with the same amount blocks auto-confirm", () => {
  const now = Date.parse("2026-12-21T12:00:00Z");
  const t = new Date(now - 120_000).toISOString();
  const order = { id: 2, order_code: "B", status: "pending_payment", cents: 1503, created_at: t };
  const topup = { kind: "topup", id: null, order_code: "top-up X", status: "pending_payment", cents: 1503, created_at: t };
  _assert.equal(_d([order, topup], 1503, "k", now).action, "ambiguous");
  _assert.notEqual(_d([topup], 1503, "k", now).action, "confirm");
  _assert.equal(_d([order], 1503, "k", now).action, "confirm");
});
