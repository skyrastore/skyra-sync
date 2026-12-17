// scripts/kirim-email.mjs — bagian murni (argumen, penolakan kode contoh, masking).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs, looksLikePlaceholder, maskEmail, resultTypeFor, mergeResultCode, USAGE } from "../scripts/kirim-email.mjs";

test("import tidak menjalankan main (tanpa env, tanpa jaringan)", () => {
  assert.equal(typeof parseArgs, "function");
});

test("parseArgs: tanpa argumen → usage berbahasa Indonesia", () => {
  const r = parseArgs([]);
  assert.equal(r.ok, false);
  assert.equal(r.error, "usage");
  assert.match(r.message, /Cara pakai/);
  assert.equal(r.message, USAGE);
  assert.equal(parseArgs(["--dry"]).error, "usage");
  assert.equal(parseArgs(["A", "B", "C"]).error, "usage");
});

test("parseArgs: kode order saja / dengan KODE / --dry di posisi mana pun", () => {
  assert.deepEqual(parseArgs(["SKY-20261216-EFE30B"]), { ok: true, orderCode: "SKY-20261216-EFE30B", kode: null, dry: false, ganti: false });
  assert.deepEqual(parseArgs(["sky-20261216-efe30b", "AB12C-34DEF-56GHJ"]), { ok: true, orderCode: "SKY-20261216-EFE30B", kode: "AB12C-34DEF-56GHJ", dry: false, ganti: false });
  assert.deepEqual(parseArgs(["--dry", "SKY-1", "abc-123"]), { ok: true, orderCode: "SKY-1", kode: "abc-123", dry: true, ganti: false });
  assert.deepEqual(parseArgs(["SKY-1", "--dry"]), { ok: true, orderCode: "SKY-1", kode: null, dry: true, ganti: false });
});

test("parseArgs: opsi tak dikenal ditolak", () => {
  const r = parseArgs(["SKY-1", "--kirim"]);
  assert.equal(r.ok, false);
  assert.equal(r.error, "usage");
  assert.match(r.message, /Opsi tidak dikenal: --kirim/);
});

test("KODE tulisan contoh ditolak dengan STOP", () => {
  for (const k of ["KODE", "KODE-ASLI-DI-SINI", "kode-voucher", "XXXX-XXXX", "contoh123", "asli", "ISI-DI-SINI"]) {
    assert.equal(looksLikePlaceholder(k), true, k);
    const r = parseArgs(["SKY-1", k]);
    assert.equal(r.ok, false, k);
    assert.equal(r.error, "placeholder", k);
    assert.match(r.message, /^STOP: kode masih tulisan contoh/);
  }
  for (const k of ["TBZK7-52QPA-NLRNF", "1234-5678-9012-3456-7890", "a1b2c3"]) assert.equal(looksLikePlaceholder(k), false, k);
  // kode ORDER tidak ikut diperiksa
  assert.equal(parseArgs(["SKY-XXXX"]).ok, true);
});

test("maskEmail: j***@gmail.com", () => {
  assert.equal(maskEmail("john@gmail.com"), "j***@gmail.com");
  assert.equal(maskEmail("a@b.co"), "a***@b.co");
  assert.equal(maskEmail("  jane.doe@mail.example.com "), "j***@mail.example.com");
  assert.equal(maskEmail("bukan-email"), "***");
  assert.equal(maskEmail("@x.com"), "***");
  assert.equal(maskEmail(null), "***");
});

test("result_type: token PLN vs voucher; merge mempertahankan isi lain", () => {
  assert.equal(resultTypeFor("ppob-token-pln"), "pln_token");
  assert.equal(resultTypeFor("voucher-steam"), "voucher_code");
  assert.equal(resultTypeFor(null), "voucher_code");
  const src = { note: "x", result_code: "LAMA" };
  const out = mergeResultCode(src, "BARU-1", "ppob-token-pln");
  assert.deepEqual(out, { note: "x", result_code: "BARU-1", result_type: "pln_token" });
  assert.deepEqual(src, { note: "x", result_code: "LAMA" });
  assert.deepEqual(mergeResultCode(null, "K1", "voucher-x"), { result_code: "K1", result_type: "voucher_code" });
});

test("skrip: kunci API tidak pernah dicetak; --dry tidak menulis DB / memanggil Resend", () => {
  const src = readFileSync(new URL("../scripts/kirim-email.mjs", import.meta.url), "utf8");
  for (const line of src.split("\n")) {
    if (/console\.(log|error)\(|stop\(`/.test(line)) assert.doesNotMatch(line, /apiKey|process\.env/, line.trim());
  }
  // satu-satunya pemakaian nilai kunci: header Authorization
  assert.equal(src.split("${apiKey}").length - 1, 1);
  assert.match(src, /Authorization: `Bearer \$\{apiKey\}`/);
  const dryReturn = src.indexOf("if (a.dry) {\n    console.log(\"[DRY]");
  assert.ok(dryReturn > 0);
  assert.ok(dryReturn < src.indexOf("await fetch(RESEND_URL"));
  assert.ok(dryReturn < src.indexOf("email_done_sent_at: new Date()"));
  assert.match(src, /if \(!a\.dry\) \{\s+const \{ error: e1 \} = await supabase\.from\("orders"\)\.update\(\{ custom_data/);
});

test("parseArgs: --ganti dikenali (izin menimpa kode yang sudah tersimpan)", async () => {
  const { parseArgs } = await import("../scripts/kirim-email.mjs");
  const a = parseArgs(["SKY-20261216-ABC123", "AB12-CD34", "--ganti"]);
  assert.equal(a.ok, true);
  assert.equal(a.ganti, true);
  assert.equal(parseArgs(["SKY-20261216-ABC123", "AB12-CD34"]).ganti, false);
});
