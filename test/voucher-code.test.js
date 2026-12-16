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
