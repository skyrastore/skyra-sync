// Cermin gambar game: nama supplier tidak boleh sampai ke pembeli lewat alamat gambar.
// Tanpa jaringan: fetch dipalsukan, file ke folder sementara.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { makeDb } from "./fake-db.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "img-mirror-"));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const newDir = (n) => fs.mkdtempSync(path.join(tmp, `${n}-`));

const M = await import("../src/image-mirror.js");
const ENV = { PUBLIC_API_BASE: "https://api.skyra.id" };
const UP1 = "https://uniplay.id/cdn/0123456789abcdef0123456789abcdef-large.avif";
const UP2 = "https://digivospaces.b-cdn.net/UniPlay/Products/fedcba9876543210.avif";

const pad = (head, n = 400) => Buffer.concat([head, Buffer.alloc(Math.max(0, n - head.length), 7)]);
const AVIF = pad(Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif\0\0\0\0avifmif1miaf", "latin1")]));
const PNG = pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
const JPG = pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
const WEBP = pad(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"));

const resp = (body, type = "image/avif", status = 200, extra = {}) => new Response(body, { status, headers: { ...(type ? { "content-type": type } : {}), ...extra } });
function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  f.calls = calls;
  return f;
}
const quiet = () => {
  const lines = [];
  const log = (m) => lines.push(m);
  log.lines = lines;
  return log;
};
const deps = (dir, fetchImpl, extra = {}) => ({ dir, env: ENV, fetchImpl, log: quiet(), ...extra });

test("host supplier: cocok host (besar/kecil, subdomain), bukan substring", () => {
  for (const u of [UP1, UP2, "https://UNIPLAY.ID/cdn/x.avif", "https://cdn.uniplay.id/x.avif", "http://uniplay.id/x", "https://DigivoSpaces.B-CDN.net/a", " https://uniplay.id/cdn/x.avif "]) {
    assert.equal(M.isSupplierImage(u), true, u);
  }
  for (const u of [null, undefined, "", 123, "garbage", "/game/petit-planet-v2.png", "https://lh3.googleusercontent.com/d/abc", "https://api.skyra.id/img/g/x.avif", "https://notuniplay.id/x", "https://uniplay.id.evil.com/x", "https://evil.com/uniplay.id/x.avif", "https://other.b-cdn.net/x"]) {
    assert.equal(M.isSupplierImage(u), false, String(u));
  }
  assert.ok(Array.isArray(M.SUPPLIER_IMAGE_HOSTS) && M.SUPPLIER_IMAGE_HOSTS.includes("uniplay.id"));
});

test("kunci: stabil, 32 hex, beda alamat beda kunci, tidak memuat nama/hash supplier", () => {
  const k = M.mirrorKey(UP1);
  assert.match(k, /^[a-f0-9]{32}$/);
  assert.equal(M.mirrorKey(UP1), k);
  assert.notEqual(M.mirrorKey(UP2), k);
  assert.notEqual(M.mirrorKey(UP1 + "?v=2"), k);
  const pub = M.mirrorPublicUrl(k, "avif", ENV);
  assert.equal(pub, `https://api.skyra.id/img/g/${k}.avif`);
  assert.doesNotMatch(pub, /uniplay|digivo|b-cdn|0123456789abcdef/i);
  assert.equal(M.publicBase({ PUBLIC_API_BASE: "https://x.test/" }), "https://x.test");
  assert.equal(M.publicBase({}), "https://api.skyra.id");
  assert.equal(M.maxPerRun({}), 20);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "5" }), 5);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "abc" }), 20);
});

test("unduh sukses: file tertulis, alamat publik benar; file yang sudah ada tidak diunduh lagi", async () => {
  M._resetMirrorState();
  const dir = path.join(newDir("ok"), "belum", "ada"); // folder dibuat otomatis
  const f = fakeFetch(() => resp(AVIF));
  const d = deps(dir, f);
  const url = await M.mirrorImage(UP1, d);
  const key = M.mirrorKey(UP1);
  assert.equal(url, `https://api.skyra.id/img/g/${key}.avif`);
  assert.deepEqual(fs.readFileSync(path.join(dir, `${key}.avif`)), AVIF);
  assert.deepEqual(fs.readdirSync(dir), [`${key}.avif`]); // tidak ada file .tmp tertinggal
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.redirect, "manual");
  assert.ok(f.calls[0].init.signal);
  assert.equal(await M.mirrorImage(UP1, d), url);
  assert.equal(f.calls.length, 1);
  assert.equal(d.log.lines.length, 0);
});

test("ekstensi HANYA dari isi file; isi yang bukan avif/webp/png/jpg ditolak apa pun header-nya", async () => {
  M._resetMirrorState();
  const dir = newDir("ext");
  const cases = [
    ["a", PNG, "image/avif", "png"],
    ["b", JPG, "image/png", "jpg"],
    ["c", WEBP, "image/jpeg", "webp"],
    ["d", pad(Buffer.from("zzzz")), "image/jpeg", null],
    ["e", pad(Buffer.from("zzzz")), "image/x-unknown", null],
    ["f", pad(Buffer.from("GIF89a")), "image/gif", null],
    ["g", pad(Buffer.from("   \n<svg xmlns='http://www.w3.org/2000/svg'>")), "image/png", null],
  ];
  for (const [n, body, type, ext] of cases) {
    const u = `https://uniplay.id/cdn/${n}.avif`;
    assert.equal(await M.mirrorImage(u, deps(dir, fakeFetch(() => resp(body, type)))), ext ? `https://api.skyra.id/img/g/${M.mirrorKey(u)}.${ext}` : null, n);
  }
});

test("ditolak → null, tidak ada file, tidak pernah melempar", async () => {
  const dir = newDir("bad");
  const big = Buffer.alloc(M.MIRROR_MAX_BYTES + 1, 1);
  const cases = {
    "text/html": () => resp("<html>".padEnd(500, "x"), "text/html"),
    "tanpa content-type": () => resp(AVIF, null),
    "svg": () => resp("<svg xmlns='http://www.w3.org/2000/svg'>".padEnd(500, " "), "image/svg+xml"),
    "svg menyamar avif": () => resp("\n  <svg onload=alert(1)>".padEnd(500, " "), "image/avif"),
    "html menyamar png": () => resp("<!doctype html><script>1</script>".padEnd(500, " "), "image/png"),
    "terlalu besar (isi)": () => resp(big),
    "terlalu besar (content-length)": () => resp(AVIF, "image/avif", 200, { "content-length": String(M.MIRROR_MAX_BYTES + 1) }),
    "terlalu kecil": () => resp(AVIF.subarray(0, 199)),
    "404": () => resp("x", "image/avif", 404),
    "500": () => resp(AVIF, "image/avif", 500),
    "redirect ke host lain": () => resp(null, null, 302, { location: "https://evil.example/x.avif" }),
    "redirect ke http": () => resp(null, null, 301, { location: "http://uniplay.id/cdn/x.avif" }),
    "redirect ke IP privat": () => resp(null, null, 307, { location: "https://127.0.0.1/x.avif" }),
    "redirect tanpa location": () => resp(null, null, 302),
    "redirect berputar": () => resp(null, null, 302, { location: UP1 }),
    "fetch melempar": () => { throw new Error("ECONNRESET"); },
    "timeout": () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); },
  };
  for (const [name, h] of Object.entries(cases)) {
    M._resetMirrorState();
    const d = deps(dir, fakeFetch(h));
    assert.equal(await M.mirrorImage(UP1, d), null, name);
    assert.equal(d.log.lines.length, 1, `${name}: tepat satu baris log`);
    assert.doesNotMatch(d.log.lines[0], /uniplay|digivo/i, `${name}: log tanpa alamat supplier`);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("SSRF: http, host asing, kredensial, port lain, bukan string → null TANPA fetch", async () => {
  M._resetMirrorState();
  const dir = newDir("ssrf");
  const f = fakeFetch(() => resp(AVIF));
  for (const u of ["http://uniplay.id/cdn/a.avif", "https://evil.example/a.avif", "https://lh3.googleusercontent.com/d/x", "https://user:pw@uniplay.id/a.avif", "https://uniplay.id:8443/a.avif", "file:///etc/passwd", "garbage", "", null, undefined, 42, {}]) {
    assert.equal(await M.mirrorImage(u, deps(dir, f)), null, String(u));
  }
  assert.equal(f.calls.length, 0);
  // log yang melempar pun tidak menjatuhkan pemanggil
  assert.equal(await M.mirrorImage("http://uniplay.id/x.avif", { dir, env: ENV, fetchImpl: f, log: () => { throw new Error("x"); } }), null);
});

test("redirect ke host supplier lain (https) diikuti", async () => {
  M._resetMirrorState();
  const dir = newDir("redir");
  const f = fakeFetch((u) => (u === UP1 ? resp(null, null, 302, { location: UP2 }) : resp(AVIF)));
  assert.equal(await M.mirrorImage(UP1, deps(dir, f)), `https://api.skyra.id/img/g/${M.mirrorKey(UP1)}.avif`);
  assert.deepEqual(f.calls.map((c) => c.url), [UP1, UP2]);
});

test("jatah per putaran + masa tunggu setelah gagal", async () => {
  M._resetMirrorState();
  const dir = newDir("cap");
  const f = fakeFetch(() => resp(AVIF));
  const budget = { left: 2 };
  const urls = [1, 2, 3, 4].map((i) => `https://uniplay.id/cdn/cap${i}.avif`);
  const got = [];
  for (const u of urls) got.push(await M.mirrorImage(u, deps(dir, f, { budget })));
  assert.deepEqual(got.map(Boolean), [true, true, false, false]);
  assert.equal(f.calls.length, 2);
  assert.equal(budget.deferred, 2);
  // yang sudah ada tidak memakan jatah
  const b2 = { left: 1 };
  assert.ok(await M.mirrorImage(urls[0], deps(dir, f, { budget: b2 })));
  assert.equal(b2.left, 1);
  // gagal → tidak dicoba lagi (dan tidak memakan jatah) sampai masa tunggu lewat
  let t = 1_000_000;
  const bad = fakeFetch(() => resp("x", "image/avif", 404));
  const b3 = { left: 5 };
  const d3 = deps(dir, bad, { budget: b3, now: () => t });
  assert.equal(await M.mirrorImage("https://uniplay.id/cdn/rusak.avif", d3), null);
  assert.equal(await M.mirrorImage("https://uniplay.id/cdn/rusak.avif", d3), null);
  assert.equal(bad.calls.length, 1);
  assert.equal(b3.left, 4);
  t += 7 * 60 * 60 * 1000;
  assert.equal(await M.mirrorImage("https://uniplay.id/cdn/rusak.avif", d3), null);
  assert.equal(bad.calls.length, 2);
});

test("resolveGameImageUrl: tiap kasus sync", async () => {
  M._resetMirrorState();
  const dir = newDir("resolve");
  const ok = fakeFetch(() => resp(AVIF));
  const fail = fakeFetch(() => resp("x", "image/avif", 503));
  const m1 = `https://api.skyra.id/img/g/${M.mirrorKey(UP1)}.avif`;
  const m2 = `https://api.skyra.id/img/g/${M.mirrorKey(UP2)}.avif`;
  // game baru, gagal → null
  assert.equal(await M.resolveGameImageUrl({ upstream: UP1 }, deps(dir, fail)), null);
  M._resetMirrorState();
  // baris lama beralamat supplier, gagal → nilai lama dikembalikan (sync tidak menulis apa pun)
  assert.equal(await M.resolveGameImageUrl({ upstream: UP1, existing: UP1 }, deps(dir, fail)), UP1);
  M._resetMirrorState();
  // game baru → alamat cermin
  assert.equal(await M.resolveGameImageUrl({ upstream: UP1 }, deps(dir, ok)), m1);
  // baris lama beralamat supplier → dimigrasi
  assert.equal(await M.resolveGameImageUrl({ upstream: UP1, existing: UP1 }, deps(dir, ok)), m1);
  // sudah cermin + upstream sama → sama persis, tanpa unduh (tidak bolak-balik)
  const n = ok.calls.length;
  assert.equal(await M.resolveGameImageUrl({ upstream: UP1, existing: m1 }, deps(dir, ok)), m1);
  assert.equal(ok.calls.length, n);
  // upstream ganti gambar → kunci baru
  assert.equal(await M.resolveGameImageUrl({ upstream: UP2, existing: m1 }, deps(dir, ok)), m2);
  // upstream ganti gambar tapi unduhan gagal → tetap cermin lama
  assert.equal(await M.resolveGameImageUrl({ upstream: "https://uniplay.id/cdn/baru.avif", existing: m1 }, deps(dir, fail)), m1);
  // terkunci → tidak disentuh, tanpa unduh
  const lockedFetch = fakeFetch(() => resp(AVIF));
  assert.equal(await M.resolveGameImageUrl({ upstream: "https://uniplay.id/cdn/k.avif", existing: "https://lh3.googleusercontent.com/d/abc", locked: true }, deps(dir, lockedFetch)), "https://lh3.googleusercontent.com/d/abc");
  assert.equal(lockedFetch.calls.length, 0);
  // upstream kosong → null (perilaku lama)
  assert.equal(await M.resolveGameImageUrl({ upstream: null, existing: m1 }, deps(dir, ok)), null);
  // host tak dikenal → tidak ditulis mentah, nilai lama dipertahankan, peringatan sekali
  const d = deps(dir, lockedFetch);
  assert.equal(await M.resolveGameImageUrl({ upstream: "https://cdn-baru.example/a.avif" }, d), null);
  assert.equal(await M.resolveGameImageUrl({ upstream: "https://cdn-baru.example/b.avif", existing: m1 }, d), m1);
  assert.equal(d.log.lines.length, 1);
  assert.match(d.log.lines[0], /cdn-baru\.example/);
  assert.equal(lockedFetch.calls.length, 0);
});

test("migrateSupplierImages: dry, limit, terkunci dilaporkan, Drive tidak disentuh", async () => {
  M._resetMirrorState();
  const dir = newDir("migrate");
  const drive = "https://lh3.googleusercontent.com/d/abc";
  const rows = () => ({
    games: [
      { id: "1", slug: "mobile-a", image_url: "https://uniplay.id/cdn/m1.avif", image_locked: false },
      { id: "2", slug: "mobile-b", image_url: "https://uniplay.id/cdn/m2.avif", image_locked: null },
      { id: "3", slug: "voucher-c", image_url: "https://digivospaces.b-cdn.net/UniPlay/Products/m3.avif", image_locked: false },
      { id: "4", slug: "terkunci", image_url: "https://uniplay.id/cdn/m4.avif", image_locked: true },
      { id: "5", slug: "sky", image_url: drive, image_locked: false },
      { id: "6", slug: "kosong", image_url: null, image_locked: false },
      { id: "7", slug: "lokal", image_url: "/game/petit-planet-v2.png", image_locked: false },
      { id: "8", slug: "rusak", image_url: "https://uniplay.id/cdn/rusak2.avif", image_locked: false },
    ],
  });
  const f = fakeFetch((u) => (u.includes("rusak2") ? resp("x", "image/avif", 404) : resp(AVIF)));

  const dbDry = makeDb(rows());
  const dry = await M.migrateSupplierImages({ supabase: dbDry, dry: true, sleepMs: 0 }, deps(dir, f));
  assert.equal(dry.found, 5);
  assert.deepEqual(dry.pending, ["mobile-a", "mobile-b", "voucher-c", "rusak"]);
  assert.deepEqual(dry.locked, ["terkunci"]);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(dbDry.tables.games, rows().games);
  assert.ok(!dbDry.calls.some((c) => c.op !== "select"));

  const db = makeDb(rows());
  const r1 = await M.migrateSupplierImages({ supabase: db, limit: 2, sleepMs: 0 }, deps(dir, f));
  assert.deepEqual(r1.mirrored, ["mobile-a", "mobile-b"]);
  assert.match(r1.sample, /^https:\/\/api\.skyra\.id\/img\/g\/[a-f0-9]{32}\.avif$/);
  assert.deepEqual(r1.pending, ["voucher-c", "rusak"]);
  const r2 = await M.migrateSupplierImages({ supabase: db, sleepMs: 0 }, deps(dir, f));
  assert.deepEqual(r2.mirrored, ["voucher-c"]);
  assert.deepEqual(r2.failed, ["rusak"]);
  assert.deepEqual(r2.locked, ["terkunci"]);
  const g = Object.fromEntries(db.tables.games.map((x) => [x.slug, x.image_url]));
  for (const s of ["mobile-a", "mobile-b", "voucher-c"]) assert.match(g[s], /^https:\/\/api\.skyra\.id\/img\/g\/[a-f0-9]{32}\.avif$/);
  assert.equal(g.terkunci, "https://uniplay.id/cdn/m4.avif");
  assert.equal(g.sky, drive);
  assert.equal(g.kosong, null);
  assert.equal(g.lokal, "/game/petit-planet-v2.png");
  assert.equal(g.rusak, "https://uniplay.id/cdn/rusak2.avif");
});

// ───────── Rute publik /img/g ─────────
function serve(dir) {
  const server = http.createServer((req, res) => M.handleMirrorRequest(req, res, { dir }));
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok(server)));
}
function hit(server, rawPath, method = "GET") {
  return new Promise((ok, no) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: rawPath, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", no);
    req.end();
  });
}

test("rute: hanya nama file sah, header benar, HEAD, traversal → 404", async () => {
  const root = newDir("route");
  const dir = path.join(root, "mirror");
  fs.mkdirSync(dir);
  const key = "0123456789abcdef0123456789abcdef";
  fs.writeFileSync(path.join(dir, `${key}.avif`), AVIF);
  fs.writeFileSync(path.join(dir, `${key}.png`), PNG);
  fs.writeFileSync(path.join(root, ".env"), "RAHASIA=1".padEnd(400, "x"));
  fs.writeFileSync(path.join(dir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg"), "kecil"); // < 200 byte
  fs.writeFileSync(path.join(dir, "catatan.txt"), "x".repeat(400));
  // symlink keluar folder cermin dengan nama yang sah
  const linkKey = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  fs.symlinkSync(path.join(root, ".env"), path.join(dir, `${linkKey}.png`));
  fs.mkdirSync(path.join(dir, "cccccccccccccccccccccccccccccccc.webp")); // folder bernama sah
  const server = await serve(dir);
  try {
    const ok = await hit(server, `/img/g/${key}.avif`);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, AVIF);
    assert.equal(ok.headers["content-type"], "image/avif");
    assert.equal(ok.headers["content-length"], String(AVIF.length));
    assert.equal(ok.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["access-control-allow-origin"], undefined);
    assert.equal((await hit(server, `/img/g/${key}.png`)).headers["content-type"], "image/png");
    assert.equal((await hit(server, `/img/g/${key}.avif?v=1`)).status, 200);

    const head = await hit(server, `/img/g/${key}.avif`, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers["content-length"], String(AVIF.length));
    assert.equal(head.headers["content-type"], "image/avif");

    const bad = [
      "/img/g/../../.env",
      "/img/g/../.env",
      "/img/g/%2e%2e/%2e%2e/.env",
      "/img/g/..%2f..%2f.env",
      "/img/g/%2e%2e%2f.env",
      `/img/g/..%5c${key}.avif`,
      `/img/g/x/../${key}.avif`,
      `/img/g/./${key}.avif`,
      `/img/g//${key}.avif`,
      `/img//g/${key}.avif`,
      `/img/g/${key.toUpperCase()}.avif`,
      `/img/g/${key}.AVIF`,
      `/img/g/${key}.svg`,
      `/img/g/${key}.html`,
      `/img/g/${key}.gif`,
      `/img/g/${key}.webp`, // sah tapi tidak ada
      `/img/g/${key}`,
      `/img/g/${key}.avif/`,
      `/img/g/${key}.avif/x`,
      `/img/g/${key}.avif%00.png`,
      `/img/g/${key.slice(0, 31)}.avif`,
      `/img/g/${key}0.avif`,
      `/img/g/%30123456789abcdef0123456789abcdef.avif`,
      "/img/g/",
      "/img/g",
      "/img/",
      "/img/g/catatan.txt",
      "/img/g/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg",
      `/img/g/${linkKey}.png`,
      "/img/g/cccccccccccccccccccccccccccccccc.webp",
      `/img/x/${key}.avif`,
      `http://evil.example/img/g/${key}.avif`,
    ];
    for (const p of bad) {
      const r = await hit(server, p);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(r.body.toString(), /RAHASIA/, p);
      assert.equal(r.headers["content-type"], "application/json", p);
    }
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS", "PATCH"]) assert.equal((await hit(server, `/img/g/${key}.avif`, m)).status, 404, m);
  } finally {
    server.close();
  }
});

test("http-server: /img/ diarahkan ke handler cermin sebelum rute lain, tanpa HMAC", () => {
  const src = fs.readFileSync(new URL("../src/http-server.js", import.meta.url), "utf8");
  const i = src.indexOf('url.pathname.startsWith("/img/")');
  assert.ok(i > 0);
  assert.match(src.slice(i, i + 120), /return handleMirrorRequest\(req, res, \{ respond \}\)/);
  assert.ok(i < src.indexOf('"/ipaymu/create") {', i));
  const ign = fs.readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(ign, /^data\/$/m);
});

// ───────── Sync katalog (supabase + supplier dipalsukan) ─────────
test("sync: baru → cermin / null; baris lama dimigrasi sesuai jatah; tidak bolak-balik; terkunci utuh", async () => {
  M._resetMirrorState();
  const dir = newDir("sync");
  const drive = "https://lh3.googleusercontent.com/d/owner";
  const img = (n) => `https://uniplay.id/cdn/${n}-large.avif`;
  const names = ["Lama Satu", "Lama Dua", "Lama Tiga", "Terkunci", "Baru Ok", "Baru Gagal"];
  const catalog = names.map((name) => ({ name, publisher: "P", image: img(name.toLowerCase().replace(/ /g, "")), denom: [] }));
  const db = makeDb({
    ops_hidden_items: [],
    products: [],
    games: [
      { id: "g1", slug: "mobile-lama-satu", name: "Lama Satu", publisher: "P", category: "mobile", image_url: img("lamasatu"), image_locked: false },
      { id: "g2", slug: "mobile-lama-dua", name: "Lama Dua", publisher: "P", category: "mobile", image_url: img("lamadua"), image_locked: false },
      { id: "g3", slug: "mobile-lama-tiga", name: "Lama Tiga", publisher: "P", category: "mobile", image_url: img("lamatiga"), image_locked: null },
      { id: "g4", slug: "mobile-terkunci", name: "Terkunci", publisher: "P", category: "mobile", image_url: drive, image_locked: true },
    ],
  });
  mock.module("../src/supabase.js", { namedExports: { supabase: db } });
  mock.module("../src/uniplay.js", {
    namedExports: { getDTU: async () => catalog, getVoucher: async () => [], getPPOB: async () => [], getSaldo: async () => 1000 },
  });
  const saved = { ...process.env };
  process.env.IMAGE_MIRROR_DIR = dir;
  process.env.PUBLIC_API_BASE = "https://api.skyra.id";
  process.env.IMAGE_MIRROR_MAX_PER_RUN = "3";
  process.env.IMAGE_MIRROR_VERIFY = "off"; // cek alamat publik diuji terpisah di bawah
  const f = fakeFetch((u) => (u.includes("barugagal") ? resp("x", "image/avif", 404) : resp(AVIF)));
  const realFetch = globalThis.fetch;
  globalThis.fetch = f;
  const realLog = console.log, realWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    const { runSync } = await import("../src/sync.js");
    const by = () => Object.fromEntries(db.tables.games.map((g) => [g.slug, g.image_url]));
    const MIR = /^https:\/\/api\.skyra\.id\/img\/g\/[a-f0-9]{32}\.avif$/;
    const noSupplier = () => { for (const g of db.tables.games) if (!["g1", "g2", "g3"].includes(g.id)) assert.equal(M.isSupplierImage(g.image_url), false, g.slug); };

    // Putaran 1: jatah 3 → dua baris lama + ... urutan katalog: lama1, lama2, lama3 terunduh; baru menunggu
    let r = await runSync();
    assert.equal(r.success, true);
    assert.equal(f.calls.length, 3);
    let g = by();
    assert.match(g["mobile-lama-satu"], MIR);
    assert.match(g["mobile-lama-dua"], MIR);
    assert.match(g["mobile-lama-tiga"], MIR);
    assert.equal(g["mobile-terkunci"], drive);
    assert.equal(g["mobile-baru-ok"], null); // game baru, jatah habis → null, bukan alamat supplier
    assert.equal(g["mobile-baru-gagal"], null);
    assert.equal(r.dtu.newGames, 2);
    assert.equal(r.dtu.updatedGames, 3);
    noSupplier();

    // Putaran 2: sisa diunduh; yang gagal tetap null
    r = await runSync();
    g = by();
    assert.match(g["mobile-baru-ok"], MIR);
    assert.equal(g["mobile-baru-gagal"], null);
    assert.equal(f.calls.length, 5);
    assert.equal(r.dtu.updatedGames, 1);
    for (const x of db.tables.games) assert.equal(M.isSupplierImage(x.image_url), false, x.slug);

    // Putaran 3: tidak ada yang berubah → tidak ada tulis, tidak ada unduhan (tidak bolak-balik)
    const before = JSON.stringify(db.tables.games);
    const writes = db.calls.filter((c) => c.table === "games" && c.op !== "select").length;
    r = await runSync();
    assert.equal(r.dtu.updatedGames, 0);
    assert.equal(r.dtu.newGames, 0);
    assert.equal(JSON.stringify(db.tables.games), before);
    assert.equal(db.calls.filter((c) => c.table === "games" && c.op !== "select").length, writes);
    assert.equal(f.calls.length, 5);

    // Upstream ganti gambar → kunci baru, baris diperbarui; terkunci tetap
    const old = by()["mobile-lama-satu"];
    catalog[0].image = img("lamasatu-v2");
    catalog[3].image = img("terkunci-v2");
    r = await runSync();
    g = by();
    assert.match(g["mobile-lama-satu"], MIR);
    assert.notEqual(g["mobile-lama-satu"], old);
    assert.equal(g["mobile-terkunci"], drive);
    assert.equal(r.dtu.updatedGames, 1);
    assert.equal(f.calls.length, 6);

    // Publisher berubah pada baris yang gambarnya gagal dicerminkan & masih alamat supplier:
    // patch tidak boleh menulis ulang alamat supplier.
    db.tables.games.push({ id: "g9", slug: "mobile-sisa", name: "Sisa", publisher: "Lama", category: "mobile", image_url: img("barugagal"), image_locked: false });
    catalog.push({ name: "Sisa", publisher: "Baru", image: img("barugagal"), denom: [] });
    const realUpdate = db.from;
    const patches = [];
    db.from = (t) => { const q = realUpdate(t); const u = q.update; q.update = (p) => { if (t === "games") patches.push(p); return u(p); }; return q; };
    r = await runSync();
    db.from = realUpdate;
    assert.equal(db.tables.games.find((x) => x.id === "g9").publisher, "Baru");
    assert.ok(patches.length >= 1);
    for (const p of patches) assert.ok(!("image_url" in p) || !M.isSupplierImage(p.image_url), JSON.stringify(p));
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.warn = realWarn;
    for (const k of ["IMAGE_MIRROR_DIR", "PUBLIC_API_BASE", "IMAGE_MIRROR_MAX_PER_RUN", "IMAGE_MIRROR_VERIFY"]) {
      if (k in saved) process.env[k] = saved[k];
      else delete process.env[k];
    }
  }
});

test("cek alamat publik: gagal → alamat cermin TIDAK dikembalikan (baris DB tidak diubah); sukses diingat; bisa dimatikan", async () => {
  M._resetMirrorState();
  const dir = newDir("verify");
  const u = "https://uniplay.id/cdn/verify-large.avif";
  const pub = `https://api.skyra.id/img/g/${M.mirrorKey(u)}.avif`;
  const logs = [];
  let heads = 0;
  const mk = (status, type) => async (url, init) => {
    heads++;
    assert.equal(init.method, "HEAD");
    assert.equal(url, pub);
    return { status, headers: { get: (k) => (k === "content-type" ? type : null) } };
  };
  const base = { ...deps(dir, fakeFetch(() => resp(AVIF))), log: (m) => logs.push(m) };
  let t = 1_000_000;
  // rute belum publik (HTML 404 dari proxy) → null, file tetap tersimpan, satu peringatan
  assert.equal(await M.mirrorImage(u, { ...base, verify: M.verifyPublicUrl, verifyFetch: mk(404, "text/html"), now: () => t }), null);
  assert.ok(fs.existsSync(path.join(dir, `${M.mirrorKey(u)}.avif`)));
  assert.equal(logs.filter((l) => /TIDAK bisa dibuka/.test(l)).length, 1);
  // masih dalam masa tunggu gagal → tidak HEAD lagi, tetap null
  assert.equal(await M.mirrorImage(u, { ...base, verify: M.verifyPublicUrl, verifyFetch: mk(200, "image/avif"), now: () => t + 1000 }), null);
  assert.equal(heads, 1);
  // setelah masa tunggu: 200 + image/* → alamat cermin, lalu diingat (tanpa HEAD lagi)
  t += 3 * 60 * 1000;
  assert.equal(await M.mirrorImage(u, { ...base, verify: M.verifyPublicUrl, verifyFetch: mk(200, "image/avif"), now: () => t }), pub);
  assert.equal(await M.mirrorImage(u, { ...base, verify: M.verifyPublicUrl, verifyFetch: mk(500, "text/html"), now: () => t + 1000 }), pub);
  assert.equal(heads, 2);
  // 200 tapi bukan gambar (halaman Cloudflare) → gagal; error jaringan → gagal, tidak melempar
  M._resetMirrorState();
  assert.equal(await M.verifyPublicUrl(pub, { env: {}, verifyFetch: mk(200, "text/html"), log: () => {}, now: () => 1 }), false);
  M._resetMirrorState();
  assert.equal(await M.verifyPublicUrl(pub, { env: {}, verifyFetch: async () => { throw new Error("ECONNREFUSED"); }, log: () => {}, now: () => 1 }), false);
  // sakelar darurat
  M._resetMirrorState();
  assert.equal(await M.verifyPublicUrl(pub, { env: { IMAGE_MIRROR_VERIFY: "off" }, verifyFetch: async () => { throw new Error("tidak boleh dipanggil"); } }), true);
  M._resetMirrorState();
});

test("IMAGE_MIRROR_MAX_PER_RUN kosong = bawaan 20, bukan 0", () => {
  assert.equal(M.maxPerRun({}), 20);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "" }), 20);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "  " }), 20);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "0" }), 0);
  assert.equal(M.maxPerRun({ IMAGE_MIRROR_MAX_PER_RUN: "5" }), 5);
});
