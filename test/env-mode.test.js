import test from "node:test";
import assert from "node:assert/strict";
import { isProductionEnv } from "../src/env-mode.js";

test("isProductionEnv: kosong / sandbox → bukan production", () => {
  assert.equal(isProductionEnv({}), false);
  assert.equal(isProductionEnv({ SKYRA_ENV: "sandbox", DOKU_ENV: "sandbox", IPAYMU_ENV: "sandbox" }), false);
  assert.equal(isProductionEnv({ SKYRA_ENV: "prod" }), false);
});

test("isProductionEnv: SKYRA_ENV saja sudah cukup (iPaymu tidak dipakai lagi)", () => {
  assert.equal(isProductionEnv({ SKYRA_ENV: "production" }), true);
  assert.equal(isProductionEnv({ SKYRA_ENV: " Production " }), true);
});

test("isProductionEnv: nama lama tetap dihormati supaya .env VPS yang jalan tidak putus", () => {
  assert.equal(isProductionEnv({ IPAYMU_ENV: "production" }), true);
  assert.equal(isProductionEnv({ DOKU_ENV: "PRODUCTION" }), true);
});
