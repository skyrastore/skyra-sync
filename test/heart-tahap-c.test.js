// Tahap C: payroll cron bisa diulang otomatis, router menahan order yang
// diminta refund penuh oleh pembeli, mapping Complaint Flag lama.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";
const L = await import("../src/heart/logic.js");
const A = await import("../src/heart/actions.js");

// DB palsu: heart_cron_runs (PK job+period) + heart_payroll_months (upsert bisa digagalkan).
function fakeDb({ failUpsertTimes = 0 } = {}) {
  const runs = new Set();
  const payroll = new Map();
  let fails = failUpsertTimes;
  return {
    runs,
    payroll,
    from(table) {
      if (table === "heart_cron_runs") {
        return {
          insert: async ({ job, period }) => {
            const k = `${job}|${period}`;
            if (runs.has(k)) return { error: { code: "23505", message: "duplicate key" } };
            runs.add(k);
            return { error: null };
          },
          delete() {
            const f = {};
            const q = {
              eq(col, val) {
                f[col] = val;
                return q;
              },
              then(res, rej) {
                runs.delete(`${f.job}|${f.period}`);
                return Promise.resolve({ error: null }).then(res, rej);
              },
            };
            return q;
          },
        };
      }
      if (table === "heart_payroll_months") {
        return {
          upsert: async (row) => {
            if (fails > 0) {
              fails--;
              return { error: { message: "connection reset" } };
            }
            payroll.set(`${row.worker_id}|${row.month}`, row);
            return { error: null };
          },
        };
      }
      throw new Error(`tabel tak terduga ${table}`);
    },
  };
}
const month = (k) => ({ monthKey: k, delivery: 100000, bonus: 0, deduction: 0, total: 100000, paid: 0, balance: 100000 });
const deps = (db, sent) => ({
  db,
  loadWorkers: async () => [
    { id: "w1", name: "John", status: "active", tg_chat_id: "1" },
    { id: "w2", name: "Sasa", status: "active", tg_chat_id: "2" },
  ],
  computePayroll: async () => [month("2026-11")],
  sendHeart: async (chat) => sent.push(chat),
  notifyHeartOwner: async () => sent.push("owner"),
});
const DEC1 = new Date("2026-11-30T17:10:00Z"); // 1 Des 00:10 WIB

test("payroll cron: gagal simpan → kunci dilepas, jam berikutnya diulang & notif hanya sekali", async () => {
  const db = fakeDb({ failUpsertTimes: 1 });
  const sent = [];
  await assert.rejects(A.monthlyPayroll(DEC1, deps(db, sent)), /payroll 2026-11 gagal \(akan diulang otomatis\)/);
  assert.equal(db.runs.has("monthly_payroll|2026-11"), false, "kunci harus dilepas");
  assert.deepEqual(sent, [], "belum ada notif saat gagal");

  const r = await A.monthlyPayroll(new Date(DEC1.getTime() + 3600_000), deps(db, sent));
  assert.equal(r.ok, true);
  assert.match(r.message, /2 worker/);
  assert.equal(db.payroll.size, 2);
  assert.equal(db.runs.has("monthly_payroll|2026-11"), true);
  assert.deepEqual(sent.sort(), ["1", "2", "owner"]);

  // jadwal berikutnya (masih tgl 1–7) → dilewati, tidak dobel
  const r2 = await A.monthlyPayroll(new Date(DEC1.getTime() + 7200_000), deps(db, sent));
  assert.match(r2.message, /dilewati/);
  assert.equal(sent.length, 3);
});

test("payroll cron: error saat memuat data juga melepas kunci", async () => {
  const db = fakeDb();
  const d = { ...deps(db, []), loadWorkers: async () => { throw new Error("timeout"); } };
  await assert.rejects(A.monthlyPayroll(DEC1, d), /timeout/);
  assert.equal(db.runs.size, 0);
});

test("payroll cron: 2 instance bersamaan → hanya satu yang menulis & mengirim", async () => {
  const db = fakeDb();
  const sent = [];
  const [a, b] = await Promise.all([A.monthlyPayroll(DEC1, deps(db, sent)), A.monthlyPayroll(DEC1, deps(db, sent))]);
  assert.equal([a.message, b.message].filter((m) => /dilewati/.test(m)).length, 1);
  assert.equal(sent.length, 3);
});

test("jadwal payroll tgl 1–7 tiap jam (retry otomatis)", () => {
  const src = fs.readFileSync(new URL("../src/heart/cron.js", import.meta.url), "utf8");
  assert.match(src, /cron\.schedule\("5 \* 1-7 \* \*", run\("payroll"/);
});

test("router menahan permintaan refund penuh pembeli, bukan parsial/ditolak", () => {
  const full = `refund_request:${JSON.stringify({ kind: "full", reason: "salah beli" })}`;
  const part = `refund_request:${JSON.stringify({ kind: "partial", reason: "lama" })}`;
  assert.equal(L.isFullRefundRequest(full), true);
  assert.equal(L.isFullRefundRequest("refund_request:{rusak"), true);
  assert.equal(L.isFullRefundRequest(part), false);
  assert.equal(L.isFullRefundRequest("refund_rejected:{}"), false);
  assert.equal(L.isFullRefundRequest(null), false);
  assert.equal(L.isRefundRequest(part), true);
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  assert.match(src, /if \(L\.isFullRefundRequest\(h\.complaint\)\) continue;/);
  assert.match(src, /\.or\("complaint\.is\.null,complaint\.not\.like\.refund_request\*"\)/);
  assert.equal(typeof A.HEART_ADMIN_ACTIONS.heart_refund_reject, "function");
});

test("mapLegacyComplaint: format Complaint Flag lama → baru", () => {
  const m = L.mapLegacyComplaint('REFUND_REQUEST:{"reason":"double order","bank":"BCA","account":"123"}');
  assert.ok(m.startsWith("refund_request:"));
  const j = JSON.parse(m.slice("refund_request:".length));
  assert.equal(j.kind, "full");
  assert.equal(j.reason, "double order");
  assert.equal(j.refund_to, "BCA 123");
  assert.equal(L.isFullRefundRequest(m), true);
  assert.equal(L.mapLegacyComplaint("PARTIAL_REFUND:375h=Rp40625"), "partial:375h=40625");
  assert.equal(L.mapLegacyComplaint("REFUND"), "refund");
  assert.equal(L.mapLegacyComplaint("REFUND_REJECTED"), "refund_rejected");
  assert.equal(L.mapLegacyComplaint(""), null);
});

test("setProductStatus lama TIDAK mengirim Telegram → set_product_status tetap tanpa notif", () => {
  const src = fs.readFileSync(new URL("../src/heart/actions.js", import.meta.url), "utf8");
  const i = src.indexOf("async function setProductStatus");
  assert.ok(i > 0);
  const body = src.slice(i, src.indexOf("\n}\n", i));
  assert.doesNotMatch(body, /sendHeart|notifyHeartOwner/);
});
