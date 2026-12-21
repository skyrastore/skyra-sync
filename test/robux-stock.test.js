// src/robux-stock.js — alert stok Robux sekali per order + modal stok sendiri + label Telegram.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.SUPABASE_URL ||= "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_KEY ||= "test-key";
const R = await import("../src/robux-stock.js");

// Fake PostgREST minimal: from(t).select().is().order().limit() / update().eq().is().select()
function fakeDb(tables) {
  return {
    from(t) {
      const rows = tables[t];
      const q = { filters: [], patch: null };
      const run = () => {
        const hit = rows.filter((r) => q.filters.every(([k, v]) => r[k] === v));
        if (q.patch) {
          hit.forEach((r) => Object.assign(r, q.patch));
          return { data: hit.map((r) => ({ ...r })), error: null };
        }
        return { data: hit.map((r) => ({ ...r })), error: null };
      };
      const api = {
        select: () => api,
        update: (p) => ((q.patch = p), api),
        eq: (k, v) => (q.filters.push([k, v]), api),
        is: (k, v) => (q.filters.push([k, v]), api),
        order: () => api,
        limit: () => api,
        then: (res, rej) => Promise.resolve(run()).then(res, rej),
      };
      return api;
    },
  };
}

test("alert stok kurang: teks Indonesia, terkirim SEKALI per order", async () => {
  const tables = { robux_stock_alerts: [{ order_id: "o1", order_code: "SKY-1", robux_needed: 1000, robux_left: 500, sent_at: null }] };
  const db = fakeDb(tables);
  const sent = [];
  const notify = async (t) => sent.push(t);
  assert.deepEqual(await R.sendRobuxStockAlerts({ db, notify }), { sent: 1 });
  assert.deepEqual(await R.sendRobuxStockAlerts({ db, notify }), { sent: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0], "⚠️ Stok Robux kurang (sisa 500, butuh 1.000). Order <code>SKY-1</code> lewat adstore.");
  assert.match(R.robuxStockAlertText({ order_code: "X", robux_needed: 100, robux_left: 0 }), /Stok Robux habis/);
});

test("alert: tabel belum ada (migrasi belum jalan) → diam, tidak error", async () => {
  const db = { from: () => ({ select: () => ({ is: () => ({ order: () => ({ limit: async () => ({ data: null, error: { code: "42P01", message: "x" } }) }) }) }) }) };
  assert.deepEqual(await R.sendRobuxStockAlerts({ db, notify: async () => assert.fail("tidak boleh kirim") }), { sent: 0 });
});

test("modal stok sendiri = jumlah alokasi aktif; selain own_stock → null", async () => {
  const db = fakeDb({ robux_stock_allocations: [
    { order_id: "o1", modal_idr: "24000.00", released_at: null },
    { order_id: "o1", modal_idr: 52000.4, released_at: null },
    { order_id: "o1", modal_idr: 999, released_at: "2026-12-21" },
  ] });
  const own = { id: "o1", order_code: "A", game_slug: "roblox-username", payment_meta: { fulfil_source: "own_stock" } };
  assert.equal(await R.ownStockModalIdr(own, db), 76000);
  assert.equal(await R.ownStockModalIdr({ ...own, payment_meta: { fulfil_source: "adstore" } }, db), null);
  assert.equal(await R.ownStockModalIdr({ ...own, game_slug: "roblox-login" }, db), null);
});

test("sumber: poller mengirim alert, sheet memakai modal stok sendiri, Telegram menandai stok sendiri", () => {
  const poller = fs.readFileSync(new URL("../src/poller.js", import.meta.url), "utf8");
  assert.match(poller, /pollPaidOrders\(\), sendRobuxStockAlerts\(\)/);
  const sheet = fs.readFileSync(new URL("../src/sheet-sync.js", import.meta.url), "utf8");
  assert.match(sheet, /if \(ownStockModal != null\) costIdrTotal = ownStockModal;/);
  assert.match(sheet, /modal_override_idr: ownStockModal/);
  const tg = fs.readFileSync(new URL("../src/telegram.js", import.meta.url), "utf8");
  assert.match(tg, /stok Robux sendiri, kirim manual/);
});
