import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_SERVICE_KEY ||= "x";

test("sheet: no. WA pembeli dikirim sebagai phone (angka dan + saja), kosong = null", async () => {
  const { sheetPhone } = await import("../src/sheet-sync.js");
  assert.equal(sheetPhone("+62 896-1608-6517"), "+6289616086517");
  assert.equal(sheetPhone("0896 1608 6517"), "089616086517");
  assert.equal(sheetPhone(""), null);
  assert.equal(sheetPhone(null), null);
  assert.equal(sheetPhone("=HYPERLINK(\"x\")"), null);
  assert.equal(sheetPhone("1".repeat(40)).length, 20);
  const src = readFileSync(new URL("../src/sheet-sync.js", import.meta.url), "utf8");
  assert.match(src, /phone: sheetPhone\(order\.phone\),/);
});

test("sheet: order gift 'sudah berteman' (tanpa friend code) tetap mengirim nama Sky", () => {
  const src = readFileSync(new URL("../src/sheet-sync.js", import.meta.url), "utf8");
  // Kursi Sharing Member dikecualikan (friend code-nya untuk lead, bukan gifter → tidak masuk ADD LIST).
  assert.match(src, /!isSharingMember\(order\) && \(order\.custom_data\?\.friend_code \|\| \(order\.game_slug === "sky-via-gift" && order\.custom_data\?\.buyer_name\)\) \? \{/);
  assert.match(src, /buyer_name: order\.custom_data\?\.buyer_name \|\| null,/);
});
