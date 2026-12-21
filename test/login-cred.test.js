// Order login: password/backup code dienkripsi di browser (web lib/login-cred.ts),
// dibuka hanya di VPS (src/login-cred.js). Round trip, ikatan, rotasi, reveal (audit dulu),
// Telegram tanpa rahasia, backfill (dry-run default, hanya angka), skrip kunci.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
mock.module("../src/supabase.js", { namedExports: { supabase: {} } });

const L = await import("../src/login-cred.js");
const { generateKeyPair } = await import("../src/joki/cred.js");
const K = generateKeyPair();
const env = { LOGIN_CRED_PRIVKEY: K.privateKeyB64 };
const SECRET = "pässwörd ✓ 123";

test("round trip, format lc1, acak per enkripsi, ikatan game+field", () => {
  const ct = L.encryptLoginSecret(SECRET, { slug: "roblox-login", field: "password" }, K.publicKeyB64);
  assert.match(ct, /^lc1:/);
  assert.equal(L.isLoginCipherText(ct), true);
  assert.ok(!Buffer.from(ct.slice(4), "base64").toString().includes("pässwörd"));
  assert.notEqual(ct, L.encryptLoginSecret(SECRET, { slug: "roblox-login", field: "password" }, K.publicKeyB64));
  assert.equal(L.decryptLoginSecret(ct, { slug: "roblox-login", field: "password", env }), SECRET);
  assert.throws(() => L.decryptLoginSecret(ct, { slug: "heartopia", field: "password", env }), /tidak bisa dibuka/);
  assert.throws(() => L.decryptLoginSecret(ct, { slug: "roblox-login", field: "backup_code", env }), /tidak bisa dibuka/);
  assert.throws(() => L.decryptLoginSecret(ct, { env: {} }), /LOGIN_CRED_PRIVKEY/);
  assert.throws(() => L.decryptLoginSecret("hunter2", { env }), /format/);
  assert.equal(L.isLoginCipherText("lc1:abc"), false);
  assert.equal(L.isLoginCipherText("v1:abc"), false);
  // error tidak pernah memuat isi rahasia
  try { L.decryptLoginSecret(ct, { slug: "x", env }); } catch (e) { assert.ok(!String(e.message).includes(SECRET)); }
});

test("rotasi: kunci lama di LOGIN_CRED_PRIVKEY_OLD_* tetap membuka; kunci Joki tidak", () => {
  const ct = L.encryptLoginSecret("abc", { slug: "s", field: "password" }, K.publicKeyB64);
  const K2 = generateKeyPair();
  assert.equal(L.decryptLoginSecret(ct, { env: { LOGIN_CRED_PRIVKEY: K2.privateKeyB64, LOGIN_CRED_PRIVKEY_OLD_20261221T000000: K.privateKeyB64 } }), "abc");
  assert.throws(() => L.decryptLoginSecret(ct, { env: { LOGIN_CRED_PRIVKEY: K2.privateKeyB64, JOKI_CRED_PRIVKEY: K.privateKeyB64 } }));
});

test("kunci rahasia = aturan web; pln_token bukan rahasia", () => {
  for (const k of ["password", "backup_code", "login_password", "otp", "pin", "secret"]) assert.equal(L.isSecretKey(k), true, k);
  for (const k of ["login_email", "login_method", "account", "username", "pln_token", "buyer_name"]) assert.equal(L.isSecretKey(k), false, k);
  assert.equal(L.isLiveSecretValue("•••"), false);
  assert.equal(L.isLiveSecretValue(""), false);
});

function fakeDb(order, { auditFails = false } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      if (table === "orders") return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: order, error: null }) }) }) };
      return { insert: async (row) => { calls.push(row); return { error: auditFails ? { message: "x" } : null }; } };
    },
  };
}

test("reveal: hanya order aktif, CATAT dulu (gagal catat = tidak dibuka), dekripsi di VPS", async () => {
  const { revealLoginCred } = await import("../src/login-cred-reveal.js");
  const id = crypto.randomUUID();
  const cd = {
    account: "a@b.c",
    password: L.encryptLoginSecret(SECRET, { slug: "sky-via-login", field: "password" }, K.publicKeyB64),
    backup_code: "",
  };
  const order = { id, status: "paid", game_slug: "sky-via-login", custom_data: cd };
  let db = fakeDb(order);
  const r = await revealLoginCred(id, { user_id: null, label: "admin" }, { db, env });
  assert.equal(r.ok, true);
  assert.deepEqual(r.data.secrets, { password: SECRET });
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0].action, "view_secret");
  assert.deepEqual(db.calls[0].after.fields, ["password"]);
  assert.ok(!JSON.stringify(db.calls[0]).includes(SECRET));
  db = fakeDb(order, { auditFails: true });
  const r2 = await revealLoginCred(id, {}, { db, env });
  assert.equal(r2.ok, false);
  assert.equal(r2.data, undefined);
  const r3 = await revealLoginCred(id, {}, { db: fakeDb({ ...order, status: "done" }), env });
  assert.equal(r3.status, 409);
  const r4 = await revealLoginCred(id, {}, { db: fakeDb(order), env: {} });
  assert.equal(r4.status, 503);
  // order lama (sebelum backfill): teks biasa dikembalikan apa adanya, tetap tercatat
  db = fakeDb({ ...order, custom_data: { password: "legacy" } });
  const r5 = await revealLoginCred(id, {}, { db, env: {} });
  assert.deepEqual(r5.data.secrets, { password: "legacy" });
  assert.equal(db.calls.length, 1);
});

test("admin-api: login_cred_reveal tidak me-log isi respons", () => {
  const src = fs.readFileSync(new URL("../src/admin-api.js", import.meta.url), "utf8");
  const blk = src.slice(src.indexOf('if (action === "login_cred_reveal")'), src.indexOf("const fn = Object.prototype.hasOwnProperty.call(ORDER_ACTIONS"));
  assert.match(blk, /revealLoginCred\(id, actor, \{ db: supabase \}\)/);
  assert.doesNotMatch(blk, /console\.log\([^)]*(rest|secrets|message)/);
});

test("Telegram: kartu order tidak pernah memuat password (teks biasa maupun ciphertext)", async () => {
  const T = await import("../src/telegram.js");
  const ct = L.encryptLoginSecret(SECRET, { slug: "roblox-login", field: "password" }, K.publicKeyB64);
  for (const pw of [ct, "plainpw-xyz"]) {
    const text = T.fmtOrder({ order_code: "SKY-1", status: "paid", game_slug: "roblox-login", game_name: "Roblox", product_name: "800 Robux", custom_data: { login_identifier: "budi", password: pw, backup_code: "123456" } });
    assert.ok(!text.includes(pw), "password tidak boleh ada");
    assert.ok(!text.includes("123456"), "backup code tidak boleh ada");
    assert.match(text, /Password: 🔒/);
    assert.match(text, /budi/);
  }
});

test("backfill: hanya teks biasa dienkripsi, ciphertext / ••• / kosong dilewati, dry-run default, hanya angka", async () => {
  const { planBackfill } = await import("../scripts/login-cred-backfill.mjs");
  const already = L.encryptLoginSecret("x", { slug: "heartopia", field: "password" }, K.publicKeyB64);
  const rows = [
    { id: "1", status: "fulfilling", game_slug: "heartopia-2", custom_data: { email: "a@b.c", password: "pw1" } },
    { id: "2", status: "done", game_slug: "heartopia", custom_data: { password: "•••" } },
    { id: "3", status: "paid", game_slug: "heartopia", custom_data: { password: already } },
    { id: "4", status: "paid", game_slug: "roblox-login", custom_data: { password: "pw2", backup_code: "99", login_identifier: "u" } },
    { id: "5", status: "paid", game_slug: "sky-via-gift", custom_data: { friend_code: "x" } },
  ];
  const { updates, counts } = planBackfill(rows, K.publicKeyB64);
  assert.deepEqual(updates.map((u) => u.id), ["1", "4"]);
  assert.equal(L.decryptLoginSecret(updates[0].custom_data.password, { slug: "heartopia-2", field: "password", env }), "pw1");
  assert.equal(updates[0].custom_data.email, "a@b.c");
  assert.equal(L.decryptLoginSecret(updates[1].custom_data.backup_code, { slug: "roblox-login", field: "backup_code", env }), "99");
  assert.deepEqual(counts["roblox-login / paid"], { orders: 1, values: 2 });
  const src = fs.readFileSync(new URL("../scripts/login-cred-backfill.mjs", import.meta.url), "utf8");
  assert.match(src, /const apply = process\.argv\.includes\("--apply"\);/);
  assert.match(src, /if \(!apply\) \{/);
  assert.doesNotMatch(src, /console\.log\([^)]*(custom_data|order_code|\.password)/);
});

test("skrip kunci: privat ke .env saja, publik cocok, tidak menimpa, --rotate mencadangkan", async () => {
  const S = await import("../scripts/login-cred-keys.mjs");
  const a = S.applyKeys("FOO=1\n");
  assert.equal(a.created, true);
  const priv = a.text.match(/^LOGIN_CRED_PRIVKEY=(.+)$/m)[1];
  assert.equal(S.publicFromPrivB64(priv), a.publicKeyB64);
  assert.match(a.text, /^FOO=1$/m);
  const ct = L.encryptLoginSecret("z", { slug: "s", field: "password" }, a.publicKeyB64);
  assert.equal(L.decryptLoginSecret(ct, { env: { LOGIN_CRED_PRIVKEY: priv } }), "z");
  const b = S.applyKeys(a.text);
  assert.equal(b.created, false);
  assert.equal(b.text, a.text);
  const c = S.applyKeys(a.text, { rotate: true });
  assert.match(c.text, /^LOGIN_CRED_PRIVKEY_OLD_\d{8}T\d{6}=/m);
  assert.notEqual(c.publicKeyB64, a.publicKeyB64);
  const src = fs.readFileSync(new URL("../scripts/login-cred-keys.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /console\.log\([^)]*privateKeyB64/);
});
