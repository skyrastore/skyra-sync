// Cek harga adstore tiap jam (VPS) — parse, dua bacaan wajib sama, payload Apps Script, peringatan 1×/hari.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { makeDb } from "./fake-db.js";

mock.module("../src/supabase.js", { namedExports: { supabase: makeDb({ admin_alerts: [] }) } });
const A = await import("../src/adstore-prices.js");

// Struktur nyata halaman adstore (nilai atribut disamarkan).
const block = (name, price, id) =>
  `<input type="radio" for="p${id}" id="p${id}" class="x" name="product" value="${id}" onchange="pick(this)"> <label for="p${id}" style="x"> <div> <a style="x" for="p${id}">${name}</a> <a style="x" class="price"> ${price} </a> </div> <img onerror="x" src="/a.png?x=1" loading="lazy" class="x"> </input> </label>`;
const page = (items) => `<html><body>${items.map(([n, p], i) => block(n, p, i + 1)).join("\n")}${items.map(([n, p], i) => block(n, p, i + 100)).join("\n")}</body></html>`;

test("parseAdstore: nama + harga, duplikat digabung, entri tanpa nama dibuang, entitas HTML", () => {
  const m = A.parseAdstore(page([["180 Heart Diamond", "48900"], ["Flower + Flow pack", "243000"], ["1", "16200"], ["Tom &amp; Jerry", "1.250"]]));
  assert.deepEqual(Object.fromEntries(m), { "180 Heart Diamond": 48900, "Flower + Flow pack": 243000, "Tom & Jerry": 1250 });
  assert.equal(A.parseAdstore("<html>tidak ada</html>").size, 0);
  // Nama sama, harga beda di halaman yang sama → tidak pasti → dibuang.
  const amb = A.parseAdstore(block("X", "1000", 1) + block("X", "2000", 2) + block("Y", "5000", 3));
  assert.deepEqual(Object.fromEntries(amb), { Y: 5000 });
});

test("agree + robuxPer100", () => {
  const a = new Map([["100 Robux", 12500], ["500 Robux", 62500], ["Z", 1]]);
  const b = new Map([["100 Robux", 12500], ["500 Robux", 63000]]);
  assert.deepEqual(Object.fromEntries(A.agree(a, b)), { "100 Robux": 12500 });
  assert.equal(A.robuxPer100(new Map([["10 Robux", 1250], ["100 Robux", 12500]])), 12500);
  assert.equal(A.robuxPer100(new Map([["50 Robux", 6300], ["500 Robux", 62500]])), 12600);
  assert.equal(A.robuxPer100(new Map([["Season Pass", 1]])), null);
});

function deps({ pages, script, alerts = [], calls = [] }) {
  let n = 0;
  return {
    fetchPage: async (slug, o) => { const p = pages[slug]; const v = typeof p === "function" ? p(n++, o) : p; return v; },
    callScript: async (payload) => { calls.push(payload); return script ? script(payload) : { success: true, changed: [], held: [] }; },
    recordAlert: async (text, meta) => { alerts.push({ text, meta }); },
    sleep: async () => {},
  };
}

test("checkSource: Robux kirim per100; Heartopia kirim map harga; tanpa peringatan bila lancar", async () => {
  A._resetAdstoreAlerts();
  const calls = [], alerts = [];
  const d = deps({
    pages: {
      "roblox-username": { ok: true, html: page([["10 Robux", "1250"], ["100 Robux", "12500"]]) },
      heartopia: { ok: true, html: page([["300 Heart Diamond", "81500"], ["Festival Pack", "81500"]]) },
    },
    calls, alerts,
  });
  assert.equal((await A.checkSource(A.ADSTORE_SOURCES[0], d)).ok, true);
  assert.equal((await A.checkSource(A.ADSTORE_SOURCES[1], d)).ok, true);
  assert.deepEqual(calls[0], { action: "adstore_prices_apply", sheet: "ROBLOX USN", per100: 12500 });
  assert.deepEqual(calls[1], { action: "adstore_prices_apply", sheet: "HEARTOPIA 2", prices: { "300 Heart Diamond": 81500, "Festival Pack": 81500 } });
  assert.equal(alerts.length, 0);
});

test("checkSource: dua bacaan beda → produk itu tidak dikirim; halaman gagal → peringatan 1×/hari, tanpa angka harga", async () => {
  A._resetAdstoreAlerts();
  const calls = [], alerts = [];
  const flip = (i) => ({ ok: true, html: page([["A", i % 2 ? "1000" : "9990"], ["B", "5000"]]) });
  const d = deps({ pages: { heartopia: flip, "sky-childern-of-the-light": { ok: false, reason: "HTTP 503" } }, calls, alerts });
  await A.checkSource(A.ADSTORE_SOURCES[1], d);
  assert.deepEqual(calls[0].prices, { B: 5000 });
  const r = await A.checkSource(A.ADSTORE_SOURCES[2], d);
  assert.equal(r.ok, false);
  await A.checkSource(A.ADSTORE_SOURCES[2], d); // jam berikutnya, masalah sama → tidak notif lagi
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].meta.level, "important");
  assert.doesNotMatch(alerts[0].text, /Rp\s?\d/);
  assert.equal(calls.length, 1, "halaman gagal → sheet tidak disentuh");
});

test("checkSource: harga ditahan (>30%) & cakupan rendah → peringatan; error sheet → peringatan", async () => {
  A._resetAdstoreAlerts();
  const alerts = [];
  const d = deps({
    pages: { "petit-planet": { ok: true, html: page([["300 Starberry", "75735"]]) } },
    script: () => ({ success: true, changed: [], held: [{ paket: "300 Starberry" }], low_coverage: true, matched: 1, rows: 6 }),
    alerts,
  });
  await A.checkSource(A.ADSTORE_SOURCES[3], d);
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].text, /DITAHAN.*300 Starberry/);
  assert.match(alerts[1].text, /1\/6/);
  const d2 = deps({ pages: { "petit-planet": { ok: true, html: page([["300 Starberry", "75735"]]) } }, script: () => ({ success: false, message: "Unknown action" }), alerts });
  const r = await A.checkSource(A.ADSTORE_SOURCES[3], d2);
  assert.equal(r.ok, false);
  assert.match(alerts.at(-1).text, /gagal ditulis/);
});

test("format halaman berubah (tidak ada harga) → peringatan, sheet tidak disentuh", async () => {
  A._resetAdstoreAlerts();
  const calls = [], alerts = [];
  const d = deps({ pages: { "roblox-username": { ok: true, html: "<html><div>baru</div></html>" } }, calls, alerts });
  const r = await A.checkSource(A.ADSTORE_SOURCES[0], d);
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0);
  assert.match(alerts[0].text, /format halaman berubah/);
});

test("startAdstorePrices: bisa dimatikan lewat env", () => {
  assert.equal(A.startAdstorePrices({ ADSTORE_PRICES_ENABLED: "false" }), null);
});

test("parsePrice: satu angka saja, format Rp/titik/sen, batas wajar", () => {
  assert.equal(A.parsePrice(" 12500 "), 12500);
  assert.equal(A.parsePrice("Rp 12.500"), 12500);
  assert.equal(A.parsePrice("Rp12.500,00"), 12500);
  assert.equal(A.parsePrice("1.590.000"), 1590000);
  assert.equal(A.parsePrice("Rp13.000 Rp12.500"), null, "harga coret + diskon → tidak pasti");
  assert.equal(A.parsePrice("50"), null);
  assert.equal(A.parsePrice("999999999"), null);
  assert.equal(A.parsePrice(""), null);
});

test("parseAdstore: atribut berisi '>' dan data-name tidak mengecoh; entitas angka", () => {
  const html = `<input data-name="product" name="x" value="1"><label><a>Salah</a><a>5000</a></label>` +
    `<input type="radio" onchange="go(v=>v>1)" name="product" value="2"> <label for="p2"><div><a>Tom&#8217;s Pack</a><a>81500</a></div></label>`;
  assert.deepEqual(Object.fromEntries(A.parseAdstore(html)), { "Tom\u2019s Pack": 81500 });
});

test("startAdstorePrices: jadwal env salah tidak membuat proses mati", () => {
  const t = A.startAdstorePrices({ ADSTORE_PRICES_CRON: "bukan cron" });
  assert.ok(t);
  t.stop();
});

test("item baru: peringatan memuat nama + usul kategori tanpa harga; dipindah → info; tertahan → 1×/hari", async () => {
  A._resetAdstoreAlerts();
  const alerts = [];
  const many = Array.from({ length: 15 }, (_, i) => ({ paket: `Item ${i + 1}`, kategori: i ? "EVENT" : "" }));
  const pages = { "petit-planet": { ok: true, html: page([["300 Starberry", "75735"]]) } };
  const d = deps({ pages, alerts, script: () => ({ success: true, changed: [], held: [], new_items: many, promoted: [{ paket: "Starberry XL", item: "Starberry Jumbo" }], blocked: [{ paket: "Sun Pack", reason: "tabel penuh" }], staging: "ok" }) });
  const r = await A.checkSource(A.ADSTORE_SOURCES[3], d);
  assert.equal(r.ok, true);
  assert.equal(alerts.length, 3);
  assert.match(alerts[0].text, /15 item belum dijual di web: Item 1 \(usul kategori: LAINNYA\), Item 2 \(usul kategori: EVENT\)/);
  assert.match(alerts[0].text, /dan 3 lainnya/);
  assert.match(alerts[0].text, /tab ITEM BARU/);
  assert.equal(alerts[0].meta.kind, "adstore_new_item");
  assert.match(alerts[1].text, /Starberry Jumbo sudah dipindahkan/);
  assert.equal(alerts[1].meta.level, "info");
  assert.match(alerts[2].text, /Sun Pack \(tabel penuh\)/);
  for (const a of alerts) assert.doesNotMatch(a.text, /\d{4,}|Rp/, "peringatan tidak boleh memuat harga supplier");
  // Jam berikutnya: tidak ada item baru lagi, yang tertahan masih sama → tidak ada notif tambahan.
  const d2 = deps({ pages, alerts, script: () => ({ success: true, changed: [], held: [], new_items: [], promoted: [], blocked: [{ paket: "Sun Pack", reason: "tabel penuh" }], staging: "ok" }) });
  await A.checkSource(A.ADSTORE_SOURCES[3], d2);
  assert.equal(alerts.length, 3);
});

test("item baru: script lama (tanpa field baru) → tidak ada notif; tab gagal diproses → peringatan", async () => {
  A._resetAdstoreAlerts();
  const alerts = [];
  const pages = { heartopia: { ok: true, html: page([["300 Heart Diamond", "82500"]]) } };
  await A.checkSource(A.ADSTORE_SOURCES[1], deps({ pages, alerts }));
  assert.equal(alerts.length, 0);
  await A.checkSource(A.ADSTORE_SOURCES[1], deps({ pages, alerts, script: () => ({ success: true, changed: [], held: [], new_items: [], staging: "error: x" }) }));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /ITEM BARU gagal diproses/);
  assert.equal(A.listNames([1, 2, 3], String, 2), "1, 2, dan 1 lainnya");
});
