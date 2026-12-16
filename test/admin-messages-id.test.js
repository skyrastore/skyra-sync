// F12: pesan aksi admin Heart/Joki berbahasa Indonesia; pesan pembeli tetap Inggris.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const joki = fs.readFileSync(new URL("../src/joki/actions.js", import.meta.url), "utf8");
const heart = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
const jokiAdmin = joki.slice(joki.indexOf("async function loadOJ("), joki.indexOf("async function buyerLoad("));
const jokiBuyer = joki.slice(joki.indexOf("async function buyerLoad("), joki.indexOf("export const JOKI_BUYER_ACTIONS"));

test("Joki admin: tidak ada lagi pesan Inggris lama", () => {
  for (const s of ["Worker not found.", "Already assigned.", "not open for this product", "Reassigned to", "Cannot disable:", "Cannot delete:", "Invalid type. Must be", "Paid Rp", "Already refunded.", "Refund rejected", "No changes.", "Already blacklisted.", "Negative values not allowed.", "} for ${w.name}", " blacklisted.`", " removed.`", "} rate: Rp", "Joki rate mode:"]) {
    assert.equal(jokiAdmin.includes(s), false, s);
  }
  assert.match(jokiAdmin, /Worker tidak ditemukan\./);
  assert.match(jokiAdmin, /Pindahkan \(reassign\) dulu/);
  // Entri payroll: sama dengan Heart ("… untuk <worker>").
  assert.match(jokiAdmin, /\.toLocaleString\("id-ID"\)\} untuk \$\{w\.name\}`/);
  assert.match(heart, /\.toLocaleString\("id-ID"\)\} untuk \$\{w\.name\}`/);
});

test("Joki pembeli tetap bahasa Inggris", () => {
  for (const s of ["Please verify with the contact used for this order.", "Pick 1 to 5 stars.", "Already rated.", "Refund requested! Admin will review it and contact you."]) {
    assert.ok(jokiBuyer.includes(s), s);
  }
});

test("Heart admin: Invalid/No payroll/Paid diterjemahkan", () => {
  for (const s of ['"Invalid."', "Invalid type. Must be", "No payroll data for", "`Paid Rp"]) assert.equal(heart.includes(s), false, s);
  assert.match(heart, /Belum ada data payroll/);
});
