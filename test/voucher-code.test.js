import { test } from "node:test";
import assert from "node:assert/strict";

test("pickResultCode: nama field yang dikenal, pola umum, dan kosong", async () => {
  const { pickResultCode } = await import("../src/result-code.js");
  assert.equal(pickResultCode({ trx_resp_voucher_code: " ABCD-1234 " }), "ABCD-1234");
  assert.equal(pickResultCode({ trxRespVoucherCode: "X1" }), "X1");
  assert.equal(pickResultCode({ voucher_code: "V9" }), "V9");
  assert.equal(pickResultCode({ trx_kode_voucher_resp: "K7" }), "K7");
  assert.equal(pickResultCode({ trx_resp_voucher_code: 12345678901234567890n.toString() }), "12345678901234567890");
  // Jawaban confirm 16/12 (tanpa kode) → null, bukan nomor referensi.
  assert.equal(pickResultCode({ trx_item: "Roblox (100 Robux)", trx_price: 20867, trx_number: "UPZO2UB", trx_status: "done" }), null);
  assert.equal(pickResultCode({ trx_resp_voucher_code: "" }), null);
  assert.equal(pickResultCode(null), null);
  assert.equal(pickResultCode(undefined), null);
});

test("resultTypeForSlug: slug nyata PLN & voucher, lainnya null", async () => {
  const { resultTypeForSlug } = await import("../src/result-code.js");
  assert.equal(resultTypeForSlug("ppob-token-pln"), "pln_token");
  assert.equal(resultTypeForSlug("voucher-roblox"), "voucher_code");
  for (const s of ["ppob-dana", "ppob-telkomsel", "app-netflix", "mobile-free-fire", "joki-mlbb", "", null, undefined]) assert.equal(resultTypeForSlug(s), null, String(s));
});

test("buyer-email memakai aturan slug yang sama dengan fulfill", async () => {
  const { waitsForResultCode } = await import("../src/buyer-email.js");
  assert.equal(waitsForResultCode({ game_slug: "ppob-token-pln" }), true);
  assert.equal(waitsForResultCode({ game_slug: "voucher-steam-wallet" }), true);
  assert.equal(waitsForResultCode({ game_slug: "ppob-gopay" }), false);
});

test("recheckResultCode: berhenti saat kode ketemu, maksimal `retries`, error tidak melempar", async () => {
  const { recheckResultCode } = await import("../src/result-code.js");
  const sleep = async () => {};
  let calls = 0;
  const log = [];
  const found = await recheckResultCode({
    check: async () => (++calls < 3 ? { trx_status: "done" } : { trx_resp_voucher_code: "1234-5678-9012-3456-7890" }),
    retries: 4, waitMs: 0, sleep, onAttempt: (a) => log.push(a),
  });
  assert.equal(found, "1234-5678-9012-3456-7890");
  assert.equal(calls, 3);
  assert.deepEqual(log.map((a) => a.found), [false, false, true]);

  calls = 0;
  const none = await recheckResultCode({ check: async () => { calls++; if (calls === 2) throw new Error("timeout"); return {}; }, retries: 4, waitMs: 0, sleep, onAttempt: (a) => log.push(a) });
  assert.equal(none, null);
  assert.equal(calls, 4);
  assert.equal(log.at(-3).error, "timeout");
});

test("missingCodeAlert: teks token PLN vs voucher, tanpa nama supplier, HTML di-escape", async () => {
  const { missingCodeAlert } = await import("../src/result-code.js");
  const pln = missingCodeAlert({ resultType: "pln_token", orderCode: "SKY-1", productName: "Token <20K>", ref: "UPX1" });
  assert.match(pln, /Token PLN belum terbaca/);
  assert.match(pln, /Token &lt;20K&gt;/);
  assert.match(pln, /ref UPX1/);
  const v = missingCodeAlert({ resultType: "voucher_code", orderCode: "SKY-2", productName: "Roblox", ref: null });
  assert.match(v, /Kode voucher belum terbaca/);
  assert.match(v, /ref \?/);
  for (const t of [pln, v]) assert.doesNotMatch(t, /uniplay/i);
});

test("fulfill.js: cek ulang kode berlaku untuk voucher DAN token PLN (lewat resultTypeForSlug)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/fulfill.js", import.meta.url), "utf8");
  assert.match(src, /const resultType = resultTypeForSlug\(order\.game_slug\);\s+if \(!resultCode && resultType && uniplayOrderId\)/);
  assert.doesNotMatch(src, /game_slug === "ppob-token-pln"/);
});

test("email done tanpa kode (voucher / PLN): jujur 'being prepared', bukan 'completed'", async () => {
  const { buildEmail } = await import("../src/buyer-email.js");
  const base = { order_code: "SKY-20261217-AAAAAA", game_name: "Token PLN", product_name: "20.000", qty: 1, status: "done" };
  const pln = buildEmail({ ...base, game_slug: "ppob-token-pln", custom_data: {} }, "done");
  assert.match(pln.text, /your token is being prepared/);
  assert.doesNotMatch(pln.text, /Good news|Order completed/);
  assert.match(pln.subject, /^Order update/);
  const v = buildEmail({ ...base, game_slug: "voucher-roblox", custom_data: {} }, "done");
  assert.match(v.html, /your code is being prepared/);
  const withCode = buildEmail({ ...base, game_slug: "ppob-token-pln", custom_data: { result_code: "1111-2222", result_type: "pln_token" } }, "done");
  assert.match(withCode.text, /Good news/);
  assert.match(withCode.text, /Your PLN token: 1111-2222/);
  const other = buildEmail({ ...base, game_slug: "mobile-free-fire", custom_data: {} }, "done");
  assert.match(other.text, /Good news/);
});

test("recheckResultCode: log yang melempar error tidak membuang kode yang sudah ketemu", async () => {
  const { recheckResultCode } = await import("../src/result-code.js");
  const code = await recheckResultCode({
    check: async () => ({ voucher_code: "ABCD-1234-EFGH" }),
    retries: 2,
    waitMs: 0,
    sleep: async () => {},
    onAttempt: async () => {
      throw new Error("log down");
    },
  });
  assert.ok(code, "kode harus tetap dikembalikan");
  const none = await recheckResultCode({
    check: async () => {
      throw new Error("supplier down");
    },
    retries: 2,
    waitMs: 0,
    sleep: async () => {},
    onAttempt: async () => {
      throw new Error("log down");
    },
  });
  assert.equal(none, null);
});
