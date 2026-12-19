import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decideEvent, buildEmail, cleanEmail, eventTimeMs, isExcludedOrder,
  MAX_EVENT_AGE_MS, RESULT_CODE_WAIT_MS, PAID_GRACE_MS, FAIL_MAX_AGE_MS,
} from "../src/buyer-email.js";
import { createEmailOutbox, mailConfig, sendViaResend, startEmailOutbox, FAIL_GRACE_MS } from "../src/email-outbox.js";

const T0 = Date.parse("2026-12-17T03:00:00.000Z"); // "sekarang"
const START = Date.parse("2026-12-17T00:00:00.000Z"); // MAIL_START_AT
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;

function order(over = {}) {
  return {
    id: "o-" + Math.random().toString(36).slice(2, 8),
    order_code: "SKY-20261217-ABC123",
    status: "paid",
    email: "buyer@example.com",
    phone: "6281234567890",
    order_source: "web",
    game_slug: "mobile-legends",
    game_name: "Mobile Legends",
    product_name: "86 Diamonds",
    qty: 2,
    total_idr: 45500,
    paid_at: iso(T0 - 5 * MIN),
    fulfilled_at: null,
    refunded_at: null,
    custom_data: { user_id: "123", server_id: "9" },
    email_paid_sent_at: null,
    email_done_sent_at: null,
    email_fail_sent_at: null,
    // kolom internal yang TIDAK BOLEH bocor ke email
    supplier: "uniplay",
    notes: "catatan internal admin",
    fulfill_log: [{ action: "UniPlay confirm", modal: 40000 }],
    ...over,
  };
}
const decide = (o, now = T0, startAt = START) => decideEvent(o, { now, startAt });

// ───────────────────────── alamat email ─────────────────────────

test("cleanEmail: valid / tidak valid", () => {
  assert.equal(cleanEmail("  Buyer.Name+tag@mail.example.co.id "), "Buyer.Name+tag@mail.example.co.id");
  for (const bad of [null, "", "   ", "nope", "a@b", "a b@c.com", "a@b..com", "a@b.c", "x@y.com, z@w.com", "<x@y.com>", "x@y.com\nBcc: z@w.com", "a".repeat(250) + "@x.com"]) {
    assert.equal(cleanEmail(bad), null, `harus ditolak: ${JSON.stringify(bad)}`);
  }
});

test("cleanEmail: karakter kontrol, '?', domain diawali titik ditolak; alamat sah yang tidak biasa tetap lolos", () => {
  for (const bad of ["a\u0000b@x.com", "ab@x\u0001y.com", "a\u007fb@x.com", "a\u001fb@x.com", "a@.x.com", "a@.com", "a?b@x.com", "a@x.com?subject=hi", "a@x.com?bcc=z@w.com"]) {
    assert.equal(cleanEmail(bad), null, `harus ditolak: ${JSON.stringify(bad)}`);
  }
  for (const ok of ["first.last+promo@gmail.com", "a@mail.sub.example.co.id", "user@example.photography", "o'brien@example.com", "user@münchen.de", "用户@例子.广告", "a_b-c@x-y.io"]) {
    assert.equal(cleanEmail(ok), ok, `harus lolos: ${ok}`);
  }
});

// ───────────────────────── keputusan kejadian ─────────────────────────

test("paid: status paid/fulfilling setelah masa tunggu → email paid", () => {
  assert.deepEqual(decide(order()), { event: "paid", variant: null, to: "buyer@example.com" });
  assert.equal(decide(order({ status: "fulfilling" })).event, "paid");
});

test("paid: baru saja dibayar (< masa tunggu) → belum dikirim, supaya order yang langsung done hanya dapat email completed", () => {
  const o = order({ paid_at: iso(T0 - PAID_GRACE_MS + 1000) });
  assert.equal(decide(o).reason, "paid_grace");
  // …lalu order itu done dalam jeda yang sama → HANYA email done
  const done = { ...o, status: "done", fulfilled_at: iso(T0 - 1000) };
  assert.equal(decide(done).event, "done");
});

test("status lain (pending/expired/cancelled) → tidak ada email", () => {
  for (const status of ["pending_payment", "expired", "cancelled", "", undefined]) assert.equal(decide(order({ status })).event, null);
});

test("KRITIS — MAIL_START_AT: kejadian sebelum fitur hidup tidak pernah dikirimi email", () => {
  const before = iso(START - 1000);
  assert.equal(decide(order({ paid_at: before })).reason, "before_start");
  assert.equal(decide(order({ status: "done", paid_at: before, fulfilled_at: before })).reason, "before_start");
  assert.equal(decide(order({ status: "failed", paid_at: before })).reason, "before_start");
  assert.equal(decide(order({ status: "refunded", paid_at: before, refunded_at: before })).reason, "before_start");
  // tepat di batas / sesudahnya → boleh
  assert.equal(decide(order({ status: "done", paid_at: before, fulfilled_at: iso(START) })).event, "done");
});

test("KRITIS — ~1.800 order lama: tidak satu pun jatuh tempo saat pertama deploy", () => {
  const statuses = ["paid", "fulfilling", "done", "failed", "refunded"];
  let due = 0;
  for (let i = 0; i < 1800; i++) {
    const at = iso(START - (i + 1) * 3600_000);
    const status = statuses[i % statuses.length];
    const o = order({ status, paid_at: at, fulfilled_at: status === "done" ? at : null, refunded_at: status === "refunded" ? at : null });
    if (decide(o).event) due++;
  }
  assert.equal(due, 0);
});

test("tanpa jam (now/startAt tidak ada) → tidak pernah mengirim", () => {
  assert.equal(decideEvent(order(), {}).event, null);
  assert.equal(decideEvent(order(), { now: T0 }).event, null);
  assert.equal(decideEvent(order(), { now: T0, startAt: NaN }).event, null);
});

test("done: butuh fulfilled_at setelah start; sudah dikirim → tidak lagi", () => {
  const o = order({ status: "done", fulfilled_at: iso(T0 - MIN) });
  assert.deepEqual(decide(o), { event: "done", variant: null, to: "buyer@example.com" });
  assert.equal(decide({ ...o, email_done_sent_at: iso(T0) }).reason, "already_sent");
  assert.equal(decide({ ...o, fulfilled_at: null }).reason, "no_event_time");
});

test("voucher / token PLN: email done menunggu result_code, maksimal 10 menit", () => {
  for (const game_slug of ["voucher-google-play", "ppob-token-pln"]) {
    const o = order({ status: "done", game_slug, fulfilled_at: iso(T0 - 2 * MIN) });
    assert.equal(decide(o).reason, "waiting_result_code", game_slug);
    // kode sudah ada → langsung
    assert.equal(decide({ ...o, custom_data: { result_code: "ABCD-1234" } }).event, "done");
    // 10 menit lewat → kirim tanpa kode
    assert.equal(decide({ ...o, fulfilled_at: iso(T0 - RESULT_CODE_WAIT_MS) }).event, "done");
  }
  // game biasa tidak menunggu
  assert.equal(decide(order({ status: "done", fulfilled_at: iso(T0 - 1000) })).event, "done");
});

test("failed: hanya order yang dibayar setelah start; refunded: pakai refunded_at", () => {
  assert.deepEqual(decide(order({ status: "failed" })), { event: "fail", variant: "failed", to: "buyer@example.com" });
  assert.equal(decide(order({ status: "failed", paid_at: null })).reason, "never_paid");
  const r = order({ status: "refunded", paid_at: iso(START - 86_400_000), refunded_at: iso(T0 - MIN) });
  assert.deepEqual(decide(r), { event: "fail", variant: "refunded", to: "buyer@example.com" });
  assert.equal(decide({ ...r, email_fail_sent_at: iso(T0) }).reason, "already_sent");
  // failed lalu di-refund → kalimat refund
  assert.equal(decide(order({ status: "failed", refunded_at: iso(T0 - MIN) })).variant, "refunded");
});

test("failed tanpa refund: batas atas 7 hari sejak dibayar", () => {
  const start = T0 - 30 * 86_400_000;
  assert.equal(decide(order({ status: "failed", paid_at: iso(T0 - FAIL_MAX_AGE_MS + 1000) }), T0, start).event, "fail");
  assert.equal(decide(order({ status: "failed", paid_at: iso(T0 - FAIL_MAX_AGE_MS - 1000) }), T0, start).reason, "too_old");
  // sudah di-refund → tetap memakai batas 24 jam sejak refunded_at, bukan paid_at
  assert.equal(decide(order({ status: "failed", paid_at: iso(T0 - 20 * 86_400_000), refunded_at: iso(T0 - MIN) }), T0, start).variant, "refunded");
});

test("batas 24 jam sejak kejadian: paid / done / refund yang sudah basi tidak dikirim", () => {
  const start = T0 - 10 * 86_400_000;
  const old = iso(T0 - MAX_EVENT_AGE_MS - 1000);
  assert.equal(decide(order({ paid_at: old }), T0, start).reason, "too_old");
  assert.equal(decide(order({ status: "done", fulfilled_at: old }), T0, start).reason, "too_old");
  assert.equal(decide(order({ status: "refunded", refunded_at: old }), T0, start).reason, "too_old");
});

test("order dibuka lagi / di-retry setelah email completed/failed → tidak disusuli email paid", () => {
  assert.equal(decide(order({ status: "fulfilling", email_done_sent_at: iso(T0) })).reason, "later_event_sent");
  assert.equal(decide(order({ status: "paid", email_fail_sent_at: iso(T0) })).reason, "later_event_sent");
});

test("order manual (WA/IG) dan order lama hasil migrasi Heart/Joki tidak dikirimi email", () => {
  assert.equal(decide(order({ order_source: "manual" })).reason, "excluded");
  assert.equal(decide(order({ custom_data: { legacy_record_id: "H-001" } })).reason, "excluded");
  assert.equal(isExcludedOrder(null), true);
});

test("alamat email tidak valid → ditandai invalid, tanpa penerima", () => {
  const d = decide(order({ email: "bukan-email" }));
  assert.equal(d.event, "paid");
  assert.equal(d.invalidEmail, true);
  assert.equal(d.to, null);
  // tidak jatuh tempo → tidak ditandai apa-apa
  assert.equal(decide(order({ email: "bukan-email", status: "pending_payment" })).invalidEmail, undefined);
});

test("eventTimeMs per kejadian", () => {
  const o = order({ fulfilled_at: iso(T0 - 1), refunded_at: null });
  assert.equal(eventTimeMs(o, "paid"), T0 - 5 * MIN);
  assert.equal(eventTimeMs(o, "done"), T0 - 1);
  assert.equal(eventTimeMs(o, "fail"), T0 - 5 * MIN);
  assert.equal(eventTimeMs({ ...o, refunded_at: iso(T0 - 7) }, "fail"), T0 - 7);
});

// ───────────────────────── isi email ─────────────────────────

const FORBIDDEN = [/uniplay/i, /\bmodal\b/i, /\blaba\b/i, /profit/i, /\bcost\b/i, /supplier/i, /catatan internal/i, /6281234567890/, /81234567890/, /password/i, /40000|40\.000/];
const INDONESIAN = [/\bpesanan\b/i, /\bpembayaran\b/i, /terima kasih/i, /\bkamu\b/i, /\banda\b/i, /\bselesai\b/i, /\bgagal\b/i];

function assertCommon(mail, o) {
  for (const part of [mail.subject, mail.html, mail.text]) {
    assert.ok(part.includes(o.order_code), "memuat kode order");
    for (const re of [...FORBIDDEN, ...INDONESIAN]) assert.doesNotMatch(part, re);
  }
  const link = `https://skyra.id/order/${o.order_code}`;
  assert.ok(mail.html.includes(`href="${link}"`));
  assert.ok(mail.text.includes(link));
  for (const part of [mail.html, mail.text]) {
    assert.ok(part.includes("Skyra Store · skyra.id"));
    assert.ok(part.includes("You received this email because this address was used for an order on skyra.id."));
    assert.ok(part.includes("Mobile Legends — 86 Diamonds"));
  }
  assert.match(mail.html, />Skyra Store</);
  assert.match(mail.html, /#091840/);
  assert.doesNotMatch(mail.html, /<img|<script|<link|url\(/i); // tanpa gambar luar / pixel pelacak
  assert.doesNotMatch(mail.subject, /[\r\n]/);
}

test("template paid: Inggris, kode, produk, qty, total Rp, tautan, langkah berikutnya", () => {
  const o = order();
  const mail = buildEmail(o, "paid");
  assertCommon(mail, o);
  assert.equal(mail.subject, "Payment received — order SKY-20261217-ABC123");
  for (const part of [mail.html, mail.text]) {
    assert.ok(part.includes("Rp45.500"));
    assert.ok(part.includes("Thank you for your order!"));
    assert.ok(part.includes("We are processing your order. You can follow the status on the order page."));
  }
  assert.match(mail.text, /Quantity: 2/);
});

test("template done: label kode per result_type + pesan jaga kerahasiaan", () => {
  const base = order({ status: "done", fulfilled_at: iso(T0) });
  const voucher = buildEmail({ ...base, custom_data: { result_code: "GPLAY-1234-5678", result_type: "voucher_code", result_customer_name: "JANGAN TAMPIL" } }, "done");
  assertCommon(voucher, base);
  assert.equal(voucher.subject, "Order completed — order SKY-20261217-ABC123");
  for (const part of [voucher.html, voucher.text]) {
    assert.ok(part.includes("Your voucher code"));
    assert.ok(part.includes("GPLAY-1234-5678"));
    assert.ok(part.includes("Keep this code private"));
    assert.ok(!part.includes("JANGAN TAMPIL"));
  }
  const pln = buildEmail({ ...base, custom_data: { result_code: "1234 5678 9012 3456 7890", result_type: "pln_token", result_customer_name: "BUDI S" } }, "done");
  for (const part of [pln.html, pln.text]) {
    assert.ok(part.includes("Your PLN token"));
    assert.ok(part.includes("1234 5678 9012 3456 7890"));
    assert.ok(part.includes("Customer name: BUDI S"));
  }
  // result_type lain / kosong: result_code bisa berisi referensi supplier → TIDAK ditampilkan
  for (const custom_data of [{ result_code: "SUPREF-998877" }, { result_code: "SUPREF-998877", result_type: "topup" }]) {
    const other = buildEmail({ ...base, custom_data }, "done");
    assertCommon(other, base);
    for (const part of [other.html, other.text]) assert.doesNotMatch(part, /SUPREF-998877|Your code|Keep this code/);
  }
  // tanpa kode: tidak ada blok kode / pesan rahasia
  const plain = buildEmail(base, "done");
  assertCommon(plain, base);
  for (const part of [plain.html, plain.text]) assert.doesNotMatch(part, /Your (voucher )?code|PLN token|Keep this code/);
});

test("template fail: kalimat netral, tanpa alasan internal, kontak WhatsApp", () => {
  const o = order({ status: "failed", fulfill_log: [{ action: "failed", reason: "UniPlay cost Rp 40.000 > harga" }] });
  const failed = buildEmail(o, "fail", "failed");
  assertCommon(failed, o);
  const refunded = buildEmail({ ...o, status: "refunded" }, "fail", "refunded");
  assertCommon(refunded, o);
  for (const part of [failed.html, failed.text]) {
    assert.ok(part.includes("We could not complete your order. If you have already paid, we will contact you about a refund or a retry."));
    assert.ok(part.includes("Reply to this email or contact us on WhatsApp +62 851-8334-6300."));
    assert.ok(!part.includes("refunded"));
  }
  for (const part of [refunded.html, refunded.text]) {
    assert.ok(part.includes("Your order has been refunded. If you paid with Skyra Wallet, the balance is already back in your wallet; otherwise we will contact you about the transfer."));
    assert.ok(part.includes("Reply to this email or contact us on WhatsApp +62 851-8334-6300."));
  }
  assert.notEqual(failed.subject, refunded.subject);
});

test("template fail: nomor WhatsApp bantuan bisa diganti (MAIL_SUPPORT_WA), kosong → default", () => {
  const o = order({ status: "failed" });
  const custom = buildEmail(o, "fail", "failed", { supportWa: "+62 811-0000-1111" });
  for (const part of [custom.html, custom.text]) {
    assert.ok(part.includes("contact us on WhatsApp +62 811-0000-1111."));
    assert.ok(!part.includes("851-8334-6300"));
  }
  assert.ok(buildEmail(o, "fail", "refunded", { supportWa: "  " }).text.includes("WhatsApp +62 851-8334-6300."));
  assert.ok(!buildEmail(o, "fail", "failed", { supportWa: "<b>x</b>" }).html.includes("<b>x</b>"));
});

test("template: nilai dari order di-escape (tanpa injeksi HTML / header)", () => {
  const o = order({ product_name: `<script>alert(1)</script> "x"`, game_name: "A&B\r\nBcc: x@y.z", custom_data: { result_code: "<b>K</b>", result_type: "voucher_code" }, status: "done" });
  const mail = buildEmail(o, "done");
  assert.doesNotMatch(mail.html, /<script>|<b>K<\/b>/);
  assert.ok(mail.html.includes("&lt;script&gt;"));
  assert.ok(mail.html.includes("&lt;b&gt;K&lt;/b&gt;"));
  assert.doesNotMatch(mail.subject, /[\r\n]/);
  assert.throws(() => buildEmail(o, "lainnya"));
});

// ───────────────────────── outbox (supabase + fetch tiruan) ─────────────────────────

const ts = (v) => (v == null ? NaN : Date.parse(v));
function colVal(r, c) {
  const m = /^([a-z_0-9]+)->>([a-z_0-9]+)$/i.exec(c);
  if (!m) return r[c];
  const v = r[m[1]]?.[m[2]];
  return v == null ? null : String(v);
}
// Tiruan supabase-js secukupnya. opts.missingColumns: tabel orders belum punya kolom email_*_sent_at.
function makeDb(tables, opts = {}) {
  const calls = [];
  const from = (name) => {
    const rows = (tables[name] ||= []);
    const st = { op: "select", patch: null, filters: [], cols: [], head: false, limit: null, returning: false };
    const touch = (c) => { st.cols.push(c); };
    const q = {
      select(cols, o = {}) { if (st.op === "select") { st.head = !!o.head; String(cols || "").split(",").forEach((c) => touch(c.trim())); } else st.returning = true; return q; },
      update(p) { st.op = "update"; st.patch = p; Object.keys(p).forEach(touch); return q; },
      eq(c, v) { touch(c); st.filters.push((r) => (/_at$/.test(c) ? ts(colVal(r, c)) === ts(v) : colVal(r, c) === v)); return q; },
      neq(c, v) { touch(c); st.filters.push((r) => colVal(r, c) !== v); return q; },
      in(c, vs) { touch(c); st.filters.push((r) => vs.includes(colVal(r, c))); return q; },
      is(c, v) { touch(c); st.filters.push((r) => (v === null ? colVal(r, c) == null : colVal(r, c) === v)); return q; },
      not(c, op, v) { touch(c); assert.equal(op, "is"); assert.equal(v, null); st.filters.push((r) => colVal(r, c) != null); return q; },
      gte(c, v) { touch(c); st.filters.push((r) => ts(colVal(r, c)) >= ts(v)); return q; },
      // Hanya bentuk "kolom.is.null" dan "kolom.neq.nilai". Seperti Postgres: NULL <> 'x' bukan true.
      or(expr) {
        const conds = String(expr).split(",").map((part) => {
          const [c, op, ...rest] = part.split(".");
          const v = rest.join(".");
          touch(c);
          if (op === "is" && v === "null") return (r) => colVal(r, c) == null;
          if (op === "neq") return (r) => colVal(r, c) != null && colVal(r, c) !== v;
          if (op === "eq") return (r) => colVal(r, c) != null && String(colVal(r, c)) === v;
          throw new Error(`makeDb.or: bentuk tidak didukung (${part})`);
        });
        st.filters.push((r) => conds.some((f) => f(r)));
        return q;
      },
      order(c, o = {}) { st.order = { c, asc: o.ascending !== false }; return q; },
      limit(n) { st.limit = n; return q; },
      run() {
        calls.push({ table: name, op: st.op });
        if (opts.failAll) return { data: null, error: { code: "XX000", message: "db down" } };
        if (name === "orders" && opts.missingColumns && st.cols.some((c) => /^email_(paid|done|fail)_sent_at$/.test(c))) {
          return { data: null, error: { code: "42703", message: "column orders.email_paid_sent_at does not exist" } };
        }
        let hit = rows.filter((r) => st.filters.every((f) => f(r)));
        if (st.op === "update") {
          hit.forEach((r) => Object.assign(r, structuredClone(st.patch)));
          return { data: st.returning ? hit.map((r) => ({ id: r.id })) : null, error: null };
        }
        if (st.head) return { data: null, count: hit.length, error: null };
        if (st.order) hit = [...hit].sort((a, b) => (ts(colVal(a, st.order.c)) - ts(colVal(b, st.order.c))) * (st.order.asc ? 1 : -1));
        if (st.limit != null) hit = hit.slice(0, st.limit);
        return { data: hit.map((r) => structuredClone(r)), error: null };
      },
      then(res, rej) { return Promise.resolve().then(() => q.run()).then(res, rej); },
    };
    return q;
  };
  return { from, calls, tables };
}

function okFetch(sent = []) {
  return async (url, init) => {
    sent.push({ url, init, body: JSON.parse(init.body) });
    return { status: 200, json: async () => ({ id: "re_1" }) };
  };
}
const quiet = { log() {}, warn() {}, error() {} };
const cfgOf = (over = {}) => ({ apiKey: "re_test_key", from: "Skyra Store <no-reply@skyra.id>", replyTo: "support@skyra.id", startAtMs: START, dailyCap: 90, sweepMs: 30_000, production: true, ...over });
function outboxOf(db, { fetchImpl, cfg, now = () => T0, alerts = [] } = {}) {
  return createEmailOutbox({ db, fetchImpl, cfg: cfg || cfgOf(), now, sleepMs: 0, log: quiet, notifyAdmin: async (text, extra, meta) => { alerts.push({ text, meta }); } });
}

test("outbox: kirim paid sekali (klaim dulu), sapuan berikutnya tidak mengulang", async () => {
  const o = order({ id: "o1" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent) });
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.equal(sent.length, 1);
  const { url, init, body } = sent[0];
  assert.equal(url, "https://api.resend.com/emails");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer re_test_key");
  assert.equal(init.headers["Idempotency-Key"], "SKY-20261217-ABC123-paid");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(body).sort(), ["from", "html", "reply_to", "subject", "text", "to"]);
  assert.deepEqual(body.to, ["buyer@example.com"]);
  assert.equal(body.from, "Skyra Store <no-reply@skyra.id>");
  assert.equal(body.reply_to, "support@skyra.id");
  assert.match(body.subject, /^Payment received/);
  assert.doesNotMatch(init.body, /uniplay|catatan internal|6281234567890|server_id/i);
  assert.equal(ts(o.email_paid_sent_at), T0);
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 1);
});

test("outbox: tiga kejadian → tiga email, masing-masing kolomnya sendiri", async () => {
  const orders = [
    order({ id: "p", order_code: "SKY-20261217-PPPPPP" }),
    order({ id: "d", order_code: "SKY-20261217-DDDDDD", status: "done", fulfilled_at: iso(T0 - MIN) }),
    order({ id: "f", order_code: "SKY-20261217-FFFFFF", status: "failed" }),
    order({ id: "r", order_code: "SKY-20261217-RRRRRR", status: "refunded", paid_at: iso(START - 86_400_000), refunded_at: iso(T0 - MIN) }),
  ];
  const db = makeDb({ orders });
  const sent = [];
  const r = await outboxOf(db, { fetchImpl: okFetch(sent), cfg: cfgOf({ failGraceMs: 0 }) }).sweep();
  assert.equal(r.sent, 4);
  assert.deepEqual(sent.map((s) => s.init.headers["Idempotency-Key"]).sort(), ["SKY-20261217-DDDDDD-done", "SKY-20261217-FFFFFF-fail-failed", "SKY-20261217-PPPPPP-paid", "SKY-20261217-RRRRRR-fail-refunded"]);
  assert.ok(orders[0].email_paid_sent_at && !orders[0].email_done_sent_at);
  assert.ok(orders[1].email_done_sent_at && !orders[1].email_paid_sent_at);
  assert.ok(orders[2].email_fail_sent_at && orders[3].email_fail_sent_at);
});

test("KRITIS — outbox: order lama (sebelum MAIL_START_AT), tanpa email, manual, legacy → tidak ada yang terkirim", async () => {
  const old = iso(START - 3600_000);
  const orders = [
    order({ id: "a", paid_at: old }),
    order({ id: "b", status: "done", paid_at: old, fulfilled_at: old }),
    order({ id: "c", status: "failed", paid_at: old }),
    order({ id: "d", status: "refunded", paid_at: old, refunded_at: old }),
    order({ id: "e", email: null }),
    order({ id: "f", order_source: "manual" }),
    order({ id: "g", custom_data: { legacy_record_id: "J-1" } }),
    order({ id: "h", status: "pending_payment", paid_at: null }),
    order({ id: "i", email: "" }),
  ];
  const db = makeDb({ orders });
  const sent = [];
  assert.deepEqual(await outboxOf(db, { fetchImpl: okFetch(sent) }).sweep(), { sent: 0 });
  assert.equal(sent.length, 0);
  assert.equal(db.calls.filter((c) => c.op === "update").length, 0);
});

test("outbox: alamat tidak valid → ditandai selesai, tidak ada panggilan Resend", async () => {
  const o = order({ id: "o1", email: "salah@" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent) });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 0);
  assert.ok(o.email_paid_sent_at);
  assert.equal(ob.state.sentToday, 0);
});

test("outbox: dua proses bertabrakan → hanya satu yang mengirim", async () => {
  const o = order({ id: "o1" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  const a = outboxOf(db, { fetchImpl: okFetch(sent) });
  const b = outboxOf(db, { fetchImpl: okFetch(sent) });
  const res = await Promise.all([a.sweep(), b.sweep()]);
  assert.equal(sent.length, 1);
  assert.equal(res.reduce((n, r) => n + (r.sent || 0), 0), 1);
  // sapuan bertumpuk di proses yang sama → yang kedua dilewati
  const o2 = order({ id: "o2", order_code: "SKY-20261217-ZZZZZZ" });
  db.tables.orders.push(o2);
  const both = await Promise.all([a.sweep(), a.sweep()]);
  assert.ok(both.some((r) => r.skipped === "busy"));
  assert.equal(sent.length, 2);
});

test("outbox: status berubah di antara baca dan klaim → tidak dikirim", async () => {
  const o = order({ id: "o1" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  // Ubah status tepat saat klaim (update pertama) dijalankan.
  const realFrom = db.from;
  let flipped = false;
  db.from = (name) => {
    const q = realFrom(name);
    const upd = q.update;
    q.update = (p) => { if (!flipped) { flipped = true; o.status = "done"; } return upd(p); };
    return q;
  };
  const ob2 = createEmailOutbox({ db, fetchImpl: okFetch(sent), cfg: cfgOf(), now: () => T0, sleepMs: 0, log: quiet });
  assert.deepEqual(await ob2.sweep(), { sent: 0 });
  assert.equal(sent.length, 0);
  assert.equal(o.email_paid_sent_at, null);
});

test("outbox: gagal sementara (jaringan / 500 / 409 idempotensi bersamaan) → klaim dilepas, dicoba lagi setelah jeda", async () => {
  for (const mode of ["network", 500, 409]) {
    const o = order({ id: "o1" });
    const db = makeDb({ orders: [o] });
    let calls = 0;
    let fail = true;
    let clock = T0;
    const fetchImpl = async () => {
      calls++;
      if (fail) {
        if (mode === "network") throw new TypeError("fetch failed");
        return { status: mode, json: async () => ({ name: mode === 409 ? "concurrent_idempotent_requests" : "internal_server_error" }) };
      }
      return { status: 200, json: async () => ({}) };
    };
    const alerts = [];
    const ob = outboxOf(db, { fetchImpl, alerts, now: () => clock });
    assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "retry" }, String(mode));
    assert.equal(o.email_paid_sent_at, null, "klaim dilepas");
    assert.equal(ob.state.sentToday, 0);
    fail = false;
    // masih dalam jeda order ini → tidak dipanggil lagi tiap 30 dtk
    clock = T0 + 30_000;
    assert.deepEqual(await ob.sweep(), { sent: 0 });
    assert.equal(calls, 1);
    clock = T0 + 5 * MIN;
    assert.deepEqual(await ob.sweep(), { sent: 1 });
    assert.ok(o.email_paid_sent_at);
    assert.equal(calls, 2);
    assert.equal(ob.state.backoff.size, 0);
    assert.equal(alerts.length, 0);
  }
});

test("outbox: satu email bermasalah tidak menahan antrean — order lain tetap terkirim; jedanya berlipat 5 → 10 menit … maks 1 jam", async () => {
  const poison = order({ id: "bad", order_code: "SKY-20261217-POISON", paid_at: iso(T0 - 2 * MIN) });
  const others = [1, 2, 3].map((n) => order({ id: `g${n}`, order_code: `SKY-20261217-GOOD0${n}`, paid_at: iso(T0 - (10 + n) * MIN) }));
  const db = makeDb({ orders: [poison, ...others] });
  const keys = [];
  let clock = T0;
  const fetchImpl = async (url, init) => {
    const key = init.headers["Idempotency-Key"];
    keys.push(key);
    return key.includes("POISON") ? { status: 503, json: async () => ({}) } : { status: 200, json: async () => ({}) };
  };
  const ob = outboxOf(db, { fetchImpl, now: () => clock, cfg: cfgOf({ startAtMs: T0 - 86_400_000 }) });
  // POISON paling baru → dicoba PERTAMA, gagal, tiga lainnya tetap terkirim di sapuan yang sama
  assert.deepEqual(await ob.sweep(), { sent: 3, skipped: "retry" });
  assert.equal(keys[0], "SKY-20261217-POISON-paid");
  assert.equal(keys.length, 4);
  assert.equal(poison.email_paid_sent_at, null);
  assert.ok(others.every((o) => o.email_paid_sent_at));
  const poisonCalls = () => keys.filter((k) => k.includes("POISON")).length;
  // jeda: +5 mnt, lalu +10, +20, +40, +60, +60 (maks 1 jam)
  const at = [];
  for (let m = 1; m <= 200; m++) {
    clock = T0 + m * MIN;
    const before = poisonCalls();
    await ob.sweep();
    if (poisonCalls() > before) at.push(m);
  }
  assert.deepEqual(at, [5, 15, 35, 75, 135, 195]);
});

test("outbox: gagal sementara beruntun (Resend/jaringan mati) → sapuan berhenti setelah 3 percobaan", async () => {
  const orders = [1, 2, 3, 4, 5, 6].map((n) => order({ id: `o${n}`, order_code: `SKY-20261217-DOWN0${n}` }));
  const db = makeDb({ orders });
  let calls = 0;
  const ob = outboxOf(db, { fetchImpl: async () => { calls++; throw new TypeError("fetch failed"); } });
  assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "retry" });
  assert.equal(calls, 3);
  assert.ok(orders.every((o) => o.email_paid_sent_at === null));
});

test("outbox: kuota / rate limit Resend (429 atau badan error menyebut kuota) → SEMUA pengiriman jeda 1 jam, SATU peringatan admin", async () => {
  for (const resp of [{ status: 429, body: { name: "rate_limit_exceeded" } }, { status: 429, body: {} }, { status: 400, body: { name: "daily_quota_exceeded", message: "You have reached your daily email sending quota" } }]) {
    const orders = [1, 2, 3].map((n) => order({ id: `o${n}`, order_code: `SKY-20261217-QUOTA${n}` }));
    const db = makeDb({ orders, admin_alerts: [] });
    const alerts = [];
    let clock = T0;
    let limited = true;
    let calls = 0;
    const fetchImpl = async () => { calls++; return limited ? { status: resp.status, json: async () => resp.body } : { status: 200, json: async () => ({}) }; };
    const ob = outboxOf(db, { fetchImpl, alerts, now: () => clock });
    assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "quota" }, JSON.stringify(resp));
    assert.equal(calls, 1, "berhenti di email pertama — tidak menghujani Resend");
    assert.ok(orders.every((o) => o.email_paid_sent_at === null), "klaim dilepas");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].meta.kind, "email_quota");
    assert.match(alerts[0].text, /Kuota email Resend/);
    assert.match(alerts[0].text, /dijeda 1 jam/);
    assert.doesNotMatch(alerts[0].text, /re_test_key/);
    // selama 1 jam: tidak ada panggilan sama sekali
    for (const m of [1, 10, 30, 59]) {
      clock = T0 + m * MIN;
      assert.deepEqual(await ob.sweep(), { skipped: "paused" });
    }
    assert.equal(calls, 1);
    // masih dibatasi setelah 1 jam → jeda lagi, TANPA peringatan kedua
    clock = T0 + 60 * MIN;
    assert.equal((await ob.sweep()).skipped, "quota");
    assert.equal(calls, 2);
    assert.equal(alerts.length, 1, "peringatan hanya sekali per hari");
    limited = false;
    clock = T0 + 121 * MIN;
    assert.deepEqual(await ob.sweep(), { sent: 3 });
  }
});

test("outbox: peringatan kuota tidak diulang kalau sudah ada hari ini (restart)", async () => {
  const db = makeDb({ orders: [order({ id: "o1" })], admin_alerts: [{ id: 1, kind: "email_quota", created_at: iso(T0 - MIN) }] });
  const alerts = [];
  const ob = outboxOf(db, { fetchImpl: async () => ({ status: 429, json: async () => ({}) }), alerts });
  assert.equal((await ob.sweep()).skipped, "quota");
  assert.equal(alerts.length, 0);
});

test("outbox: gagal sementara tetapi kejadian sudah lewat 24 jam → berhenti (klaim dipertahankan)", async () => {
  const o = order({ id: "o1", paid_at: iso(T0 - MAX_EVENT_AGE_MS + 1000) });
  const db = makeDb({ orders: [o] });
  let clock = T0;
  let calls = 0;
  const fetchImpl = async () => { calls++; clock = T0 + 5000; return { status: 503, json: async () => ({}) }; };
  const ob = outboxOf(db, { fetchImpl, now: () => clock, cfg: cfgOf({ startAtMs: T0 - 10 * 86_400_000 }) });
  assert.equal((await ob.sweep()).skipped, "retry");
  assert.ok(o.email_paid_sent_at, "klaim TIDAK dilepas");
  await ob.sweep();
  assert.equal(calls, 1);
});

test("outbox: ditolak 4xx (mis. 422) → klaim dipertahankan, tidak dicoba lagi, lanjut ke order berikutnya", async () => {
  const bad = order({ id: "o1", order_code: "SKY-20261217-BAD000", paid_at: iso(T0 - 10 * MIN) });
  const good = order({ id: "o2", order_code: "SKY-20261217-GOOD00" });
  const db = makeDb({ orders: [bad, good] });
  const keys = [];
  const fetchImpl = async (url, init) => {
    keys.push(init.headers["Idempotency-Key"]);
    return init.headers["Idempotency-Key"].includes("BAD000") ? { status: 422, json: async () => ({ name: "validation_error" }) } : { status: 200, json: async () => ({}) };
  };
  const ob = outboxOf(db, { fetchImpl });
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.ok(bad.email_paid_sent_at && good.email_paid_sent_at);
  await ob.sweep();
  assert.equal(keys.length, 2);
});

test("outbox: 401/403 (kunci/domain) → klaim dilepas, jeda 10 menit, satu peringatan admin tanpa kunci API", async () => {
  const o = order({ id: "o1" });
  const db = makeDb({ orders: [o] });
  const alerts = [];
  let clock = T0;
  let status = 403;
  let calls = 0;
  const fetchImpl = async () => { calls++; return { status, json: async () => ({ name: "invalid_api_key" }) }; };
  const ob = outboxOf(db, { fetchImpl, alerts, now: () => clock });
  assert.equal((await ob.sweep()).skipped, "config");
  assert.equal(o.email_paid_sent_at, null);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].meta.kind, "email_config");
  assert.doesNotMatch(alerts[0].text, /re_test_key/);
  assert.equal((await ob.sweep()).skipped, "paused");
  assert.equal(calls, 1);
  clock = T0 + 11 * MIN;
  assert.equal((await ob.sweep()).skipped, "config");
  assert.equal(alerts.length, 1, "peringatan hanya sekali");
  status = 200;
  clock = T0 + 22 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  // setelah satu email berhasil, 401/403 berikutnya diperingatkan LAGI
  assert.equal(ob.state.configAlerted, false);
  db.tables.orders.push(order({ id: "o2", order_code: "SKY-20261217-LATER1", paid_at: iso(T0 + 20 * MIN) }));
  status = 401;
  clock = T0 + 30 * MIN;
  assert.equal((await ob.sweep()).skipped, "config");
  assert.equal(alerts.length, 2);
});

test("outbox: batas harian — berhenti di batas, SATU peringatan admin (Indonesia), lanjut besok", async () => {
  const orders = [1, 2, 3, 4].map((n) => order({ id: `o${n}`, order_code: `SKY-20261217-00000${n}` }));
  const db = makeDb({ orders, admin_alerts: [] });
  const sent = [];
  const alerts = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), alerts, cfg: cfgOf({ dailyCap: 2 }), now: () => clock });
  assert.deepEqual(await ob.sweep(), { sent: 2, skipped: "cap" });
  assert.equal(sent.length, 2);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].meta.kind, "email_cap");
  assert.match(alerts[0].text, /Batas email harian tercapai/);
  assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "cap" });
  assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "cap" });
  assert.equal(sent.length, 2);
  assert.equal(alerts.length, 1, "peringatan hanya sekali per hari");
  assert.equal(orders.filter((o) => o.email_paid_sent_at).length, 2, "sisanya tidak diklaim");
  // hari UTC berikutnya (masih < 24 jam sejak dibayar) → sisanya terkirim
  clock = Date.parse("2026-12-18T00:00:30.000Z");
  assert.deepEqual(await ob.sweep(), { sent: 2 });
  assert.equal(sent.length, 4);
});

test("outbox: batas harian dihitung dari DB setelah restart; peringatan tidak diulang kalau sudah ada hari ini", async () => {
  const already = [1, 2].map((n) => order({ id: `s${n}`, order_code: `SKY-20261217-SENT0${n}`, status: "done", fulfilled_at: iso(T0 - 30 * MIN), email_paid_sent_at: iso(T0 - 40 * MIN), email_done_sent_at: iso(T0 - 20 * MIN) }));
  const yesterday = order({ id: "y", status: "done", fulfilled_at: iso(T0 - 5 * 3600_000), email_done_sent_at: iso(T0 - 5 * 3600_000) });
  const pending = order({ id: "n", order_code: "SKY-20261217-NEW001" });
  const db = makeDb({ orders: [...already, yesterday, pending], admin_alerts: [{ id: 1, kind: "email_cap", created_at: iso(T0 - MIN) }] });
  const sent = [];
  const alerts = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), alerts, cfg: cfgOf({ dailyCap: 4 }) });
  assert.deepEqual(await ob.sweep(), { sent: 0, skipped: "cap" });
  assert.equal(ob.state.sentToday, 4); // 2 paid + 2 done hari ini; yang kemarin (UTC) tidak dihitung
  assert.equal(sent.length, 0);
  assert.equal(alerts.length, 0);
});

test("outbox: migrasi belum dijalankan (kolom tidak ada) → TIDAK mengirim, log sekali", async () => {
  const rows = [order({ id: "o1" })];
  for (const k of ["email_paid_sent_at", "email_done_sent_at", "email_fail_sent_at"]) delete rows[0][k];
  const db = makeDb({ orders: rows }, { missingColumns: true });
  const sent = [];
  const warns = [];
  const ob = createEmailOutbox({ db, fetchImpl: okFetch(sent), cfg: cfgOf(), now: () => T0, sleepMs: 0, log: { ...quiet, warn: (m) => warns.push(String(m)) } });
  for (let i = 0; i < 3; i++) assert.deepEqual(await ob.sweep(), { skipped: "schema" });
  assert.equal(sent.length, 0);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /2026121620_buyer_emails\.sql/);
  assert.equal(db.calls.filter((c) => c.op === "update").length, 0);
});

test("outbox: DB error → tidak mengirim", async () => {
  const db = makeDb({ orders: [order({ id: "o1" })] }, { failAll: true });
  const sent = [];
  assert.deepEqual(await outboxOf(db, { fetchImpl: okFetch(sent) }).sweep(), { skipped: "error" });
  assert.equal(sent.length, 0);
});

// ── status failed sementara (masa tunggu MAIL_FAIL_GRACE_MS) ──

test("outbox: failed sementara lalu kembali fulfilling → TIDAK ada email", async () => {
  const o = order({ id: "f1", status: "failed", email_paid_sent_at: iso(T0 - 4 * MIN) });
  const db = makeDb({ orders: [o] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock });
  for (const m of [0, 1, 5, 14]) {
    clock = T0 + m * MIN;
    assert.deepEqual(await ob.sweep(), { sent: 0 }, `menit ${m}`);
  }
  assert.equal(ob.state.failSeen.size, 1);
  o.status = "fulfilling"; // admin retry
  for (const m of [14.5, 15, 16, 60]) {
    clock = T0 + m * MIN;
    assert.deepEqual(await ob.sweep(), { sent: 0 }, `menit ${m}`);
  }
  assert.equal(sent.length, 0);
  assert.equal(o.email_fail_sent_at, null);
  assert.equal(ob.state.failSeen.size, 0, "catatan dilupakan begitu order keluar dari failed");
  // gagal LAGI nanti → masa tunggu mulai dari awal, bukan dari catatan lama
  o.status = "failed";
  clock = T0 + 61 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  clock = T0 + 75 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  clock = T0 + 76 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
});

test("outbox: failed sementara lalu done → HANYA email completed", async () => {
  const o = order({ id: "f1", status: "failed", email_paid_sent_at: iso(T0 - 4 * MIN) });
  const db = makeDb({ orders: [o] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  clock = T0 + 3 * MIN;
  o.status = "done";
  o.fulfilled_at = iso(clock);
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  clock = T0 + 30 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.deepEqual(sent.map((s) => s.init.headers["Idempotency-Key"]), ["SKY-20261217-ABC123-done"]);
  assert.match(sent[0].body.subject, /^Order completed/);
  assert.equal(o.email_fail_sent_at, null);
});

test("outbox: failed lalu di-refund dalam masa tunggu → HANYA email refunded (langsung)", async () => {
  const o = order({ id: "f1", status: "failed" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  clock = T0 + 2 * MIN;
  o.refunded_at = iso(clock); // refund Heart/Joki: status masih failed, refunded_at terisi
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  o.status = "refunded";
  clock = T0 + 40 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 1);
  assert.match(sent[0].body.subject, /^Order refunded/);
  assert.ok(sent[0].body.text.includes("Your order has been refunded."));
  assert.ok(!sent[0].body.text.includes("could not complete"));
});

test("outbox: failed yang tetap failed → email not completed setelah masa tunggu (default 15 menit)", async () => {
  assert.equal(FAIL_GRACE_MS, 15 * MIN);
  const o = order({ id: "f1", status: "failed" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock });
  for (const m of [0, 7, 14.9]) {
    clock = T0 + m * MIN;
    assert.deepEqual(await ob.sweep(), { sent: 0 }, `menit ${m}`);
  }
  assert.equal(o.email_fail_sent_at, null);
  clock = T0 + 15 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.match(sent[0].body.subject, /^Order not completed/);
  assert.ok(sent[0].body.text.includes("We could not complete your order."));
  assert.equal(ob.state.failSeen.size, 0);
  clock = T0 + 16 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 1);
});

test("outbox: di-refund tepat di antara baca dan klaim → email not completed TIDAK dikirim; sapuan berikutnya mengirim refunded", async () => {
  const o = order({ id: "f1", status: "failed" });
  const db = makeDb({ orders: [o] });
  const sent = [];
  const realFrom = db.from;
  let flipped = false;
  db.from = (name) => {
    const q = realFrom(name);
    const upd = q.update;
    q.update = (p) => { if (!flipped) { flipped = true; o.refunded_at = iso(T0); } return upd(p); };
    return q;
  };
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), cfg: cfgOf({ failGraceMs: 0 }) });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(o.email_fail_sent_at, null);
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.match(sent[0].body.subject, /^Order refunded/);
});

test("outbox: failed yang dibayar > 7 hari lalu tidak dikirimi email dan tidak ikut terpilih", async () => {
  const o = order({ id: "f1", status: "failed", paid_at: iso(T0 - FAIL_MAX_AGE_MS - MIN) });
  const db = makeDb({ orders: [o] });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), cfg: cfgOf({ startAtMs: T0 - 30 * 86_400_000, failGraceMs: 0 }) });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(ob.state.failSeen.size, 0);
  assert.equal(sent.length, 0);
});

test("outbox: 20 baris basi (failed + refund > 24 jam) tidak menghalangi baris baru", async () => {
  const start = T0 - 10 * 86_400_000;
  const stale = Array.from({ length: 20 }, (_, n) =>
    order({ id: `s${n}`, order_code: `SKY-20261215-STALE${n}`, status: "failed", paid_at: iso(T0 - 3 * 86_400_000 + n * MIN), refunded_at: iso(T0 - 2 * 86_400_000 + n * MIN) }));
  const fresh = order({ id: "fresh", order_code: "SKY-20261217-FRESH1", status: "failed", paid_at: iso(T0 - 20 * MIN) });
  const db = makeDb({ orders: [...stale, fresh] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock, cfg: cfgOf({ startAtMs: start }) });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(ob.state.failSeen.size, 1, "hanya baris baru yang diamati");
  clock = T0 + 15 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.deepEqual(sent.map((s) => s.init.headers["Idempotency-Key"]), ["SKY-20261217-FRESH1-fail-failed"]);
  assert.ok(stale.every((o) => o.email_fail_sent_at === null));
});

test("outbox: order_source NULL tetap dikirimi email; email kosong tidak; nomor WA dari konfigurasi", async () => {
  const a = order({ id: "a", order_code: "SKY-20261217-NULLSR", order_source: null, status: "refunded", refunded_at: iso(T0 - MIN) });
  const b = order({ id: "b", email: "" });
  const db = makeDb({ orders: [a, b] });
  const sent = [];
  assert.deepEqual(await outboxOf(db, { fetchImpl: okFetch(sent), cfg: cfgOf({ supportWa: "+62 811-0000-1111" }) }).sweep(), { sent: 1 });
  assert.equal(sent[0].init.headers["Idempotency-Key"], "SKY-20261217-NULLSR-fail-refunded");
  assert.ok(sent[0].body.text.includes("WhatsApp +62 811-0000-1111."));
  assert.equal(b.email_paid_sent_at, null);
});

test("outbox: voucher menunggu result_code, lalu terkirim dengan kode", async () => {
  const o = order({ id: "v1", order_code: "SKY-20261217-VCH001", status: "done", game_slug: "voucher-google-play", fulfilled_at: iso(T0 - MIN), custom_data: {} });
  const db = makeDb({ orders: [o] });
  const sent = [];
  let clock = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => clock });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  o.custom_data = { result_code: "GP-AAAA-BBBB", result_type: "voucher_code" };
  clock = T0 + 30_000;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.ok(sent[0].body.text.includes("Your voucher code: GP-AAAA-BBBB"));
  // tanpa kode sama sekali → terkirim setelah 10 menit
  const o2 = order({ id: "v2", order_code: "SKY-20261217-VCH002", status: "done", game_slug: "ppob-token-pln", fulfilled_at: iso(T0), custom_data: {} });
  db.tables.orders.push(o2);
  clock = T0 + 9 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  clock = T0 + 10 * MIN;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.doesNotMatch(sent[1].body.text, /PLN token/);
});

// ───────────────────────── konfigurasi / saklar fitur ─────────────────────────

test("mailConfig: default dan override env", () => {
  const boot = T0;
  const d = mailConfig({}, boot);
  assert.equal(d.apiKey, "");
  assert.equal(d.from, "Skyra Store <no-reply@skyra.id>");
  assert.equal(d.replyTo, "support@skyra.id");
  assert.equal(d.dailyCap, 90);
  assert.equal(d.startAtMs, boot, "MAIL_START_AT kosong → waktu proses menyala");
  assert.equal(d.production, false);
  const c = mailConfig({ RESEND_API_KEY: " k ", MAIL_FROM: "X <x@skyra.id>", MAIL_REPLY_TO: "r@skyra.id", MAIL_DAILY_CAP: "50", MAIL_START_AT: "2026-12-17T00:00:00Z", IPAYMU_ENV: "production" }, boot);
  assert.equal(c.apiKey, "k");
  assert.equal(c.from, "X <x@skyra.id>");
  assert.equal(c.replyTo, "r@skyra.id");
  assert.equal(c.dailyCap, 50);
  assert.equal(c.startAtMs, START);
  assert.equal(c.production, true);
  const bad = mailConfig({ MAIL_START_AT: "besok", MAIL_DAILY_CAP: "abc" }, boot);
  assert.equal(bad.startAtMs, boot, "MAIL_START_AT tidak valid → waktu proses menyala, bukan 1970");
  assert.equal(bad.startAtInvalid, true);
  assert.equal(bad.dailyCap, 90);
});

test("mailConfig: MAIL_DAILY_CAP kosong / spasi / 0 / negatif / bukan angka → default 90 (bukan 0)", () => {
  const cap = (v) => mailConfig(v === undefined ? {} : { MAIL_DAILY_CAP: v }, T0);
  for (const v of [undefined, "", " ", "   "]) {
    assert.equal(cap(v).dailyCap, 90, JSON.stringify(v));
    assert.equal(cap(v).dailyCapInvalid, false, `tidak diisi bukan kesalahan: ${JSON.stringify(v)}`);
  }
  for (const v of ["0", "abc", "-5", "0.4"]) {
    assert.equal(cap(v).dailyCap, 90, v);
    assert.equal(cap(v).dailyCapInvalid, true, v);
  }
  assert.equal(cap("50").dailyCap, 50);
  assert.equal(cap(" 50 ").dailyCap, 50);
  assert.equal(cap("50").dailyCapInvalid, false);
});

test("mailConfig: MAIL_FAIL_GRACE_MS, MAIL_SUPPORT_WA, MAIL_START_AT terlalu lampau", () => {
  const d = mailConfig({}, T0);
  assert.equal(d.failGraceMs, 15 * MIN);
  assert.equal(d.supportWa, "+62 851-8334-6300");
  assert.equal(d.startAtStale, false);
  for (const v of ["", " ", "abc", "-1"]) assert.equal(mailConfig({ MAIL_FAIL_GRACE_MS: v }, T0).failGraceMs, 15 * MIN, JSON.stringify(v));
  assert.equal(mailConfig({ MAIL_FAIL_GRACE_MS: "60000" }, T0).failGraceMs, 60_000);
  assert.equal(mailConfig({ MAIL_SUPPORT_WA: " +62 811-0000-1111 " }, T0).supportWa, "+62 811-0000-1111");
  assert.equal(mailConfig({ MAIL_START_AT: iso(T0 - 59 * MIN) }, T0).startAtStale, false);
  assert.equal(mailConfig({ MAIL_START_AT: iso(T0 - 61 * MIN) }, T0).startAtStale, true);
  assert.equal(mailConfig({ MAIL_START_AT: iso(T0 + 61 * MIN) }, T0).startAtStale, false);
});

test("saat menyala: MAIL_START_AT lampau TANPA order tertunda → tidak ada peringatan MAIL_START_AT; MAIL_DAILY_CAP tidak valid tetap diperingatkan — tetap AKTIF", async () => {
  const warns = [];
  const timers = [];
  const db = makeDb({ orders: [] });
  const r = await startEmailOutbox(
    { RESEND_API_KEY: "re_secret_value", IPAYMU_ENV: "production", MAIL_START_AT: "2020-01-01T00:00:00Z", MAIL_DAILY_CAP: "0" },
    { db, notifyAdmin: async () => {}, log: { ...quiet, warn: (...a) => warns.push(a.join(" ")) }, setInterval: (fn, ms) => { timers.push(ms); return 1; } },
  );
  assert.ok(r?.outbox, "tidak diblokir");
  assert.equal(timers.length, 1);
  assert.deepEqual(await r.pendingCheck, { count: 0, truncated: false });
  assert.equal(warns.filter((w) => /MAIL_START_AT/.test(w)).length, 0);
  assert.equal(warns.filter((w) => /MAIL_DAILY_CAP/.test(w)).length, 1);
  assert.match(warns.find((w) => /MAIL_DAILY_CAP/.test(w)), /tidak valid.*default 90/);
  assert.doesNotMatch(warns.join("\n"), /re_secret_value/);
  // .env.example disalin apa adanya (semua nilai kosong) → tanpa peringatan, batas tetap 90
  const warns2 = [];
  const r2 = await startEmailOutbox(
    { RESEND_API_KEY: "re_secret_value", IPAYMU_ENV: "production", MAIL_FROM: "", MAIL_REPLY_TO: "", MAIL_START_AT: "", MAIL_DAILY_CAP: "", MAIL_SWEEP_INTERVAL_MS: "", MAIL_FAIL_GRACE_MS: "", MAIL_SUPPORT_WA: "" },
    { db, notifyAdmin: async () => {}, log: { ...quiet, warn: (...a) => warns2.push(a.join(" ")) }, setInterval: () => 1 },
  );
  assert.ok(r2?.outbox);
  assert.equal(warns2.length, 0);
});

test("fitur MATI tanpa RESEND_API_KEY: tidak ada query, tidak ada timer, satu baris log", async () => {
  const logs = [];
  const db = makeDb({ orders: [order()] });
  let timers = 0;
  const r = await startEmailOutbox({ IPAYMU_ENV: "production" }, { db, log: { ...quiet, log: (m) => logs.push(m) }, setInterval: () => { timers++; } });
  assert.equal(r, null);
  assert.equal(db.calls.length, 0);
  assert.equal(timers, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /MATI \(RESEND_API_KEY kosong\)/);
});

test("fitur MATI saat semua gateway sandbox (order sandbox bukan order sungguhan)", async () => {
  const logs = [];
  let timers = 0;
  const db = makeDb({ orders: [order()] });
  const r = await startEmailOutbox({ RESEND_API_KEY: "re_secret_value" }, { db, log: { ...quiet, log: (m) => logs.push(m) }, setInterval: () => { timers++; } });
  assert.equal(r, null);
  assert.equal(timers, 0);
  assert.equal(db.calls.length, 0);
  assert.match(logs[0], /uji coba/);
});

test("fitur AKTIF: timer dipasang, kunci API tidak pernah masuk log", async () => {
  const logs = [];
  const db = makeDb({ orders: [] });
  const timers = [];
  const log = { log: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")), error: (...a) => logs.push(a.join(" ")) };
  const r = await startEmailOutbox(
    { RESEND_API_KEY: "re_secret_value", IPAYMU_ENV: "production", MAIL_START_AT: new Date(Date.now() - 5 * MIN).toISOString() },
    { db, notifyAdmin: async () => {}, log, setInterval: (fn, ms) => { timers.push(ms); return 1; } },
  );
  assert.ok(r?.outbox);
  assert.deepEqual(timers, [30_000]);
  assert.equal(await r.pendingCheck, null);
  assert.equal(db.calls.length, 0, "tidak ada query saat boot (MAIL_START_AT belum lampau)");
  assert.match(logs.join("\n"), /AKTIF/);
  assert.doesNotMatch(logs.join("\n"), /re_secret_value/);
});

test("C7 saat menyala (MAIL_START_AT lampau): peringatan hanya kalau ada order yang akan dikirimi email — satu baris berisi jumlah, tanpa kode/email, tanpa mengirim", async () => {
  const now = Date.now();
  const startAt = new Date(now - 3 * 24 * 60 * MIN).toISOString();
  const env = { RESEND_API_KEY: "re_secret_value", IPAYMU_ENV: "production", MAIL_START_AT: startAt };
  const run = async (db) => {
    const out = [];
    const log = { log: (...a) => out.push(a.join(" ")), warn: (...a) => out.push(a.join(" ")), error: (...a) => out.push(a.join(" ")) };
    let fetched = 0;
    const r = await startEmailOutbox(env, { db, notifyAdmin: async () => {}, log, fetchImpl: async () => { fetched++; return { status: 200 }; }, setInterval: () => 1 });
    const p = await r.pendingCheck;
    return { out, p, fetched };
  };
  // 2 jatuh tempo (paid + done); sisanya TIDAK dihitung: sudah dikirimi, sebelum MAIL_START_AT, > 24 jam, alamat tidak valid.
  const rows = [
    order({ id: "p1", order_code: "SKY-P1", email: "satu@example.com", paid_at: iso(now - 10 * MIN) }),
    order({ id: "d1", order_code: "SKY-D1", email: "dua@example.com", status: "done", paid_at: iso(now - 30 * MIN), fulfilled_at: iso(now - 20 * MIN), email_paid_sent_at: iso(now - 29 * MIN) }),
    order({ id: "s1", order_code: "SKY-S1", paid_at: iso(now - 10 * MIN), email_paid_sent_at: iso(now - 9 * MIN) }),
    order({ id: "o1", order_code: "SKY-O1", paid_at: iso(now - 5 * 24 * 60 * MIN) }),
    order({ id: "o2", order_code: "SKY-O2", paid_at: iso(now - 30 * 60 * MIN) }),
    order({ id: "b1", order_code: "SKY-B1", email: "bukan-email", paid_at: iso(now - 10 * MIN) }),
  ];
  const db = makeDb({ orders: rows });
  const a = await run(db);
  assert.deepEqual(a.p, { count: 2, truncated: false });
  const warn = a.out.filter((l) => /PERINGATAN/.test(l));
  assert.equal(warn.length, 1);
  assert.match(warn[0], /PERINGATAN — 2 order sejak MAIL_START_AT .* akan dikirimi/);
  assert.doesNotMatch(a.out.join("\n"), /SKY-|example\.com|re_secret_value/);
  assert.equal(a.out.filter((l) => /AKTIF — sapuan tiap 30 dtk, batas 90\/hari, hanya kejadian sejak /.test(l)).length, 1);
  // baca saja: tidak ada email terkirim, tidak ada kolom email_*_sent_at yang berubah
  assert.equal(a.fetched, 0);
  assert.equal(db.calls.filter((c) => c.op !== "select").length, 0);
  assert.equal(rows[0].email_paid_sent_at, null);
  assert.equal(rows[1].email_done_sent_at, null);

  // tidak ada yang tertunda → tidak ada baris tambahan, AKTIF tetap
  const b = await run(makeDb({ orders: [rows[2], rows[3], rows[4]] }));
  assert.deepEqual(b.p, { count: 0, truncated: false });
  assert.equal(b.out.length, 1);
  assert.match(b.out[0], /AKTIF/);

  // query gagal / melempar → diam, proses tetap menyala
  const broken = { from: () => { throw new Error("db mati"); } };
  const c = await run(broken);
  assert.equal(c.p, null);
  assert.equal(c.out.length, 1);
  assert.match(c.out[0], /AKTIF/);
});

test("sendViaResend: klasifikasi hasil, tidak pernah melempar", async () => {
  const msg = { apiKey: "k", from: "f", replyTo: "r", to: "a@b.co", subject: "s", html: "<p>h</p>", text: "t", idempotencyKey: "X-paid" };
  const f = (status) => async () => ({ status, json: async () => { throw new Error("bukan json"); } });
  assert.equal((await sendViaResend(msg, f(200))).kind, "ok");
  assert.equal((await sendViaResend(msg, f(401))).kind, "config");
  assert.equal((await sendViaResend(msg, f(403))).kind, "config");
  assert.equal((await sendViaResend(msg, f(422))).kind, "reject");
  assert.equal((await sendViaResend(msg, f(409))).kind, "reject");
  const named = (status, body) => async () => ({ status, json: async () => body });
  assert.equal((await sendViaResend(msg, named(409, { name: "concurrent_idempotent_requests" }))).kind, "retry");
  assert.equal((await sendViaResend(msg, named(409, { name: "invalid_idempotent_request" }))).kind, "reject");
  assert.equal((await sendViaResend(msg, f(429))).kind, "quota");
  assert.equal((await sendViaResend(msg, named(429, { name: "rate_limit_exceeded" }))).kind, "quota");
  assert.equal((await sendViaResend(msg, named(400, { name: "x", message: "Daily quota reached" }))).kind, "quota");
  assert.equal((await sendViaResend(msg, named(403, { name: "rate_limit_exceeded" }))).kind, "config", "401/403 tetap masalah konfigurasi");
  assert.equal((await sendViaResend(msg, f(502))).kind, "retry");
  assert.equal((await sendViaResend(msg, async () => { throw new Error("ECONNRESET"); })).kind, "retry");
});

// ── Keranjang (cart): satu email "payment received" per keranjang ──
const cartRow = (i, over = {}) =>
  order({
    id: `c${i}`, order_code: `SKY-20261217-CART0${i}`, product_name: `Item ${i}`, qty: i, total_idr: 50041,
    cart_id: "c1", cart_index: i, cart_size: 3, cart_code: "SKY-20261217-CART01", cart_total_idr: 150123, ...over,
  });

test("outbox keranjang: SATU email paid (mendaftar semua item); baris lain ditandai SETELAH terkirim; completed tetap per item", async () => {
  const rows = [cartRow(2), cartRow(1), cartRow(3)];
  const single = order({ id: "s1", order_code: "SKY-20261217-SINGLE" });
  const db = makeDb({ orders: [...rows, single] });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent) });
  assert.deepEqual(await ob.sweep(), { sent: 2 }); // 1 keranjang + 1 order tunggal
  const cartMail = sent.find((m) => /CART01/.test(m.body.subject));
  assert.ok(cartMail);
  assert.equal(cartMail.init.headers["Idempotency-Key"], "SKY-20261217-CART01-paid");
  assert.match(cartMail.body.text, /Items: 3 items/);
  assert.match(cartMail.body.text, /Item 1: Item 1 — Rp50\.041\nItem 2: Item 2 × 2 — Rp50\.041\nItem 3: Item 3 × 3 — Rp50\.041/);
  assert.match(cartMail.body.text, /Total paid: Rp150\.123/);
  assert.equal(sent.filter((m) => /CART0[23]/.test(m.body.subject)).length, 0);
  for (const r of rows) assert.equal(ts(r.email_paid_sent_at), T0, r.order_code);
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 2);
  rows[0].status = "done";
  rows[0].fulfilled_at = new Date(T0).toISOString();
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.match(sent[2].body.subject, /^Order completed — order SKY-20261217-CART02/);
});

test("outbox keranjang: baris PERTAMA sudah done sebelum email paid terkirim → email keranjang TETAP dikirim (lewat baris lain), sekali", async () => {
  const doneAt = new Date(T0 - 30_000).toISOString();
  const rows = [cartRow(1, { status: "done", fulfilled_at: doneAt, email_done_sent_at: doneAt }), cartRow(2), cartRow(3)];
  const db = makeDb({ orders: rows });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent) });
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.match(sent[0].body.subject, /^Payment received — order SKY-20261217-CART01/);
  assert.match(sent[0].body.text, /Items: 3 items/);
  for (const r of rows) assert.equal(ts(r.email_paid_sent_at), T0, r.order_code); // kunci di baris pertama + baris lain
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 1);
});

test("outbox keranjang: kirim GAGAL sementara → tidak ada baris yang ditandai; dicoba lagi dan terkirim sekali", async () => {
  const rows = [cartRow(1), cartRow(2), cartRow(3)];
  const db = makeDb({ orders: rows });
  let fail = true;
  const sent = [];
  let t = T0;
  const fetchImpl = async (url, init) => {
    if (fail) return { status: 500, json: async () => ({}) };
    return okFetch(sent)(url, init);
  };
  const ob = outboxOf(db, { fetchImpl, now: () => t });
  const r1 = await ob.sweep();
  assert.equal(r1.sent, 0);
  for (const r of rows) assert.equal(r.email_paid_sent_at ?? null, null, r.order_code); // tidak ada yang ditandai
  // masih dalam jeda coba-ulang → tidak ada percobaan, tetap tidak ada yang ditandai
  t = T0 + 60_000;
  await ob.sweep();
  for (const r of rows) assert.equal(r.email_paid_sent_at ?? null, null, r.order_code);
  fail = false;
  t = T0 + 6 * 60_000;
  assert.deepEqual(await ob.sweep(), { sent: 1 });
  assert.equal(sent.length, 1);
  for (const r of rows) assert.equal(ts(r.email_paid_sent_at), t, r.order_code);
});

test("outbox keranjang: klaim email keranjang sedang dipegang proses lain → baris lain TIDAK ditandai dulu (baru setelah 2 menit)", async () => {
  const claimedAt = new Date(T0 - 10_000).toISOString();
  const rows = [cartRow(1, { email_paid_sent_at: claimedAt }), cartRow(2), cartRow(3)];
  const db = makeDb({ orders: rows });
  const sent = [];
  let t = T0;
  const ob = outboxOf(db, { fetchImpl: okFetch(sent), now: () => t });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(rows[1].email_paid_sent_at ?? null, null);
  assert.equal(rows[2].email_paid_sent_at ?? null, null);
  t = T0 + 3 * 60_000;
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 0); // tidak pernah email kedua
  assert.equal(ts(rows[1].email_paid_sent_at), t);
  assert.equal(ts(rows[2].email_paid_sent_at), t);
});

test("outbox keranjang: item keranjang belum lengkap terbaca → ditunda, tidak ada yang diklaim/dikirim", async () => {
  const anchor = order({ id: "c1", order_code: "SKY-20261217-CART01", cart_id: "c1", cart_index: 1, cart_size: 3, cart_code: "SKY-20261217-CART01", cart_total_idr: 150123 });
  const db = makeDb({ orders: [anchor] });
  const sent = [];
  const ob = outboxOf(db, { fetchImpl: okFetch(sent) });
  assert.deepEqual(await ob.sweep(), { sent: 0 });
  assert.equal(sent.length, 0);
  assert.equal(anchor.email_paid_sent_at ?? null, null);
});
