// Joki Tahap A (QC) — toggle stok/game panel menolak produk & game Joki; poller & Telegram berpagar.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { makeDb } from "./fake-db.js";

const P = "33333333-3333-4333-8333-333333333333";
const db = makeDb({ admin_audit_log: [], games: [{ slug: "joki-sky", name: "Joki Sky Service", is_active: true }], products: [{ id: P, name: "1 Day CR Grey", supplier: "joki-sky", supplier_sku: "joki-sky-1-day-cr-grey", is_available: false }] });
mock.module("../src/supabase.js", { namedExports: { supabase: db } });
mock.module("../src/sheet-sync.js", { namedExports: { pullPricelist: async () => ({ success: true }), fetchGifters: async () => ({ gifters: [] }) } });
mock.module("../src/uniplay.js", { namedExports: { getSaldo: async () => 0 } });
mock.module("../src/nightly-balance.js", { namedExports: { postBalanceUpdate: async () => ({ success: true }) } });
const { handleOps, JOKI_REFUSE_MSG } = await import("../src/admin-ops.js");
const actor = { user_id: "a-1", label: "owner@mail" };

test("ops_stock_toggle & ops_game_toggle menolak Joki Sky", async () => {
  const s = await handleOps("ops_stock_toggle", { product_id: P, on: true }, actor);
  assert.deepEqual([s.ok, s.status, s.message], [false, 409, JOKI_REFUSE_MSG]);
  assert.equal(db.tables.products[0].is_available, false);
  const g = await handleOps("ops_game_toggle", { slug: "joki-sky", on: false }, actor);
  assert.deepEqual([g.ok, g.status], [false, 409]);
  assert.equal(db.tables.games[0].is_active, true);
  assert.equal(db.tables.admin_audit_log.length, 0);
});

// Poller & kartu/callback Telegram tidak bisa dijalankan tanpa jaringan Telegram — kontrak sumber dikunci di sini.
test("kontrak: poller, fulfill & Telegram mengecualikan joki-sky", () => {
  const poller = fs.readFileSync(new URL("../src/poller.js", import.meta.url), "utf8");
  assert.match(poller, /supplier\.not\.in\.\(manual,lapakgaming,heart,joki-sky\)/);
  assert.match(poller, /const isManual = [^\n]*isJoki/);
  const tg = fs.readFileSync(new URL("../src/telegram.js", import.meta.url), "utf8");
  assert.match(tg, /if \(isJokiOrder\(hcheck\)\) \{\s*await answerCallback\(cb\.id, JOKI_ONLY_MSG\)/);
  assert.match(tg, /\["confirm_paid", "cancel", "cancel_yes"\]\.includes\(action\)[\s\S]{0,300}jokiConfirmBlocked\(jcheck\)/);
  assert.match(tg, /\.or\("supplier\.not\.in\.\(heart,joki-sky\),status\.eq\.pending_payment"\)/);
  assert.match(tg, /isHeartOrder\(order\) \|\| isJokiOrder\(order\) \? \{ inline_keyboard: \[\] \}/);
  assert.match(tg, /\} else if \(isJokiOrder\(order\)\) \{[\s\S]{0,200}keyboard = undefined;/);
});
