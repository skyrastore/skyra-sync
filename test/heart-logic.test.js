// node --test test/  — logika murni Heart, kasus dari data nyata
// (PriceList & DeliveryLogs_MASTER sistem lama, Des 2026).
import test from "node:test";
import assert from "node:assert/strict";
import * as L from "../src/heart/logic.js";
import { load as loadOct } from "./fixtures/heart-oct2026.js";

// WIB helper: "2026-12-12 12:45" → Date
const wib = (s) => new Date(s.replace(" ", "T") + ":00+07:00");

test("snapshot upah 70% = Rp/100 heart (cocok kolom Rate DeliveryLogs)", () => {
  const snap = (price, q) => L.rateSnapshot({ mode: "percentage", pct: 70, priceIdr: price, rateQtyHeart: q });
  assert.equal(snap(115000, 1200), 6708); // MECH/KEVY Reguler 1200 → 6708
  assert.equal(snap(15000, 150), 7000); // Reguler 150 → 7000
  assert.equal(snap(20000, 100), 14000); // ISAG Instant 100 → 14000
  assert.equal(snap(45000, L.rateQty("event", null, 7, 100)), 4500); // Event 7 hari × 100 → 4500
  assert.equal(L.rateSnapshot({ mode: "per100", per100: 9200 }), 9200);
  assert.equal(L.rateSnapshot({ mode: "percentage", pct: 150, priceIdr: 20000, rateQtyHeart: 100 }), 14000); // pct tidak valid → 70
});

test("daily reguler/event dari pricelist + fallback lama", () => {
  assert.equal(L.regulerDaily(1200, 50), 50);
  assert.equal(L.regulerDaily(1050, null), 25);
  assert.equal(L.regulerDaily(1200, null), 50);
  assert.equal(L.eventDaily(100), 100);
  assert.equal(L.eventDaily(undefined), 50);
});

test("hari Sky & reset 15:00 WIB", () => {
  assert.equal(L.skyDay(wib("2026-12-12 12:45")), "2026-12-11");
  assert.equal(L.skyDay(wib("2026-12-11 12:37")), "2026-12-10");
  assert.equal(L.skyDay(wib("2026-12-12 14:59")), "2026-12-11");
  assert.equal(L.skyDay(wib("2026-12-12 15:00")), "2026-12-12");
  assert.equal(L.skyDayStart(wib("2026-12-12 12:45")).toISOString(), wib("2026-12-11 15:00").toISOString());
  assert.equal(L.skyDayStart(wib("2026-12-12 16:00")).toISOString(), wib("2026-12-12 15:00").toISOString());
  // John kirim 11/12 12:37, berikutnya 12/12 12:45 → boleh (hari Sky beda)
  assert.equal(L.canSendToday(wib("2026-12-11 12:37"), wib("2026-12-12 12:45")), true);
  // kirim 12/12 15:10 lalu coba lagi 20:00 → tidak boleh; 13/12 15:01 → boleh
  assert.equal(L.canSendToday(wib("2026-12-12 15:10"), wib("2026-12-12 20:00")), false);
  assert.equal(L.canSendToday(wib("2026-12-12 15:10"), wib("2026-12-13 15:01")), true);
  assert.equal(L.canSendToday(null, new Date()), true);
  // setting reset 14 (default kode lama) tetap bisa
  assert.equal(L.skyDay(wib("2026-12-12 14:30"), 14), "2026-12-12");
});

const W = (o) => ({ status: "active", limit_instant: 5, limit_special: 2, limit_reguler: 30, open_instant: true, open_special: true, open_reguler: true, open_event: true, ...o });

test("findWorker: round-robin persis (bukan beban terkecil)", () => {
  const john = W({ id: "j", name: "John" });
  const sasa = W({ id: "s", name: "Sasa" });
  let r = L.findWorker([john, sasa], "instant", {}, -1);
  assert.equal(r.worker.name, "John");
  r = L.findWorker([john, sasa], "instant", { j: 4 }, r.nextIndex);
  assert.equal(r.worker.name, "Sasa"); // walau Sasa juga kosong, giliran
  r = L.findWorker([john, sasa], "instant", { j: 4, s: 0 }, r.nextIndex);
  assert.equal(r.worker.name, "John");
  // John penuh → hanya Sasa
  r = L.findWorker([john, sasa], "instant", { j: 5 }, 0);
  assert.equal(r.worker.name, "Sasa");
  // slot tutup / resign / limit 0
  assert.equal(L.findWorker([W({ id: "a", open_special: false }), W({ id: "b", status: "resigned" }), W({ id: "c", limit_special: 0 })], "special").worker, null);
  // event pakai limit reguler + open_event
  assert.equal(L.findWorker([W({ id: "x", limit_reguler: 1 })], "event", { x: 1 }).worker, null);
  assert.equal(L.findWorker([W({ id: "x", limit_reguler: 1, open_event: false })], "event", {}).worker, null);
  // lama tidak cek work_status: worker banwave tetap bisa dapat order
  assert.equal(L.findWorker([W({ id: "b", work_status: "banwave" })], "instant").worker.id, "b");
  // indeks lama melebihi jumlah available → modulo
  assert.equal(L.findWorker([john], "instant", {}, 5).worker.name, "John");
});

test("hari pause worker (getWorkerPausedDays)", () => {
  const log = [
    { status: "banwave", at: wib("2026-12-02 10:00") },
    { status: "running", at: wib("2026-12-04 10:00") },
  ];
  assert.equal(L.pausedDays(log, wib("2026-12-01 10:00"), wib("2026-12-06 10:00")), 2);
  assert.equal(L.pausedDays(log, wib("2026-12-03 10:00"), wib("2026-12-06 10:00")), 1); // status awal banwave
  assert.equal(L.pausedDays([{ status: "holiday", at: wib("2026-12-05 10:00") }], wib("2026-12-01 10:00"), wib("2026-12-06 10:00")), 1);
  assert.equal(L.pausedDays([], wib("2026-12-01 10:00"), wib("2026-12-06 10:00")), 0);
});

test("deadline 3 hari + penalti Rp2.000/100 heart (instant/special saja)", () => {
  const start = wib("2026-12-01 10:00");
  const base = { productType: "instant", rate: 14000, startedAt: start, deadlineDays: 3, penaltyPer100: 2000 };
  assert.deepEqual(L.effectiveRate({ ...base, deliveredAt: wib("2026-12-04 09:59") }), { rate: 14000, late: false });
  assert.deepEqual(L.effectiveRate({ ...base, deliveredAt: wib("2026-12-04 10:01") }), { rate: 12000, late: true });
  assert.deepEqual(L.effectiveRate({ ...base, deliveredAt: wib("2026-12-04 10:01"), paused: 1 }), { rate: 14000, late: false });
  assert.deepEqual(L.effectiveRate({ ...base, rate: 1500, deliveredAt: wib("2026-12-10 10:00") }), { rate: 0, late: true });
  assert.deepEqual(L.effectiveRate({ ...base, productType: "reguler", rate: 7000, deliveredAt: wib("2026-12-30 10:00") }), { rate: 7000, late: false });
  assert.equal(L.wageFor(100, 12000), 12000);
  assert.equal(L.wageFor(50, 6708), 3354);
  assert.equal(L.wageFor(25, 7000), 1750);
});

test("payroll bulanan: cap qty, adjust, bonus/potongan/bayar, migrated dilewati", () => {
  const dels = [
    // ISAG instant 100 @14000 (12/12)
    { id: 1, order_id: "isag", delivered_at: wib("2026-12-12 10:00"), amount: 100, wage_idr: 14000, status: "sent", product_type: "instant", order_qty: 100 },
    // MECH reguler 1200: dua kali 50 @6708
    { id: 2, order_id: "mech", delivered_at: wib("2026-12-11 12:37"), amount: 50, wage_idr: 3354, status: "sent", product_type: "reguler", order_qty: 1200 },
    { id: 3, order_id: "mech", delivered_at: wib("2026-12-12 12:45"), amount: 50, wage_idr: 3354, status: "sent", product_type: "reguler", order_qty: 1200 },
    // koreksi Partial Received: 50 → 30
    { id: 4, order_id: "mech", delivered_at: wib("2026-12-12 13:00"), amount: -20, wage_idr: -1341.6, status: "adjust", product_type: "reguler" },
    // kelebihan kirim di atas qty (cap): qty 100, sudah 100, kirim 25 lagi → upah 0
    { id: 5, order_id: "isag", delivered_at: wib("2026-12-12 11:00"), amount: 25, wage_idr: 3500, status: "sent", product_type: "instant", order_qty: 100 },
    // order migrated tidak dibayar ulang
    { id: 6, order_id: "old", delivered_at: wib("2026-12-12 11:00"), amount: 25, wage_idr: 1750, status: "sent", product_type: "reguler", order_qty: 150, order_source: "migrated" },
    // November
    { id: 7, order_id: "nov", delivered_at: wib("2026-11-30 23:00"), amount: 25, wage_idr: 1750, status: "sent", product_type: "reguler", order_qty: 150 },
  ];
  const adj = [
    { month: "2026-12-01", kind: "bonus", amount_idr: 5000 },
    { month: "2026-12-01", kind: "deduction", amount_idr: 2000 },
    { month: "2026-12-01", kind: "payment", amount_idr: 10000 },
    { month: "2026-11-01", kind: "payment", amount_idr: 1750 },
  ];
  const [dec, nov] = L.payrollMonthly(dels, adj);
  assert.equal(dec.monthKey, "2026-12");
  assert.equal(dec.delivery, Math.round(14000 + 3354 + 3354 - 1341.6)); // 19366
  assert.equal(dec.total, 19366 + 5000 - 2000);
  assert.equal(dec.paid, 10000);
  assert.equal(dec.balance, 12366);
  assert.equal(dec.state, "partial");
  assert.equal(L.remainingToPay(dec), 12366);
  assert.equal(nov.monthKey, "2026-11");
  assert.equal(nov.state, "full");
  assert.equal(L.totalOwed([dec, nov]), 12366);
});

test("refund penuh hanya bila belum diproses (port approveRefund guard)", () => {
  assert.equal(L.canFullRefund({ product_type: "instant", sent: 0, worker_id: null }).ok, true);
  assert.equal(L.canFullRefund({ product_type: "instant", sent: 0, worker_id: "j" }).ok, false);
  assert.equal(L.canFullRefund({ product_type: "reguler", sent: 0, worker_id: "j", bot_added: false }).ok, true);
  assert.equal(L.canFullRefund({ product_type: "reguler", sent: 0, worker_id: "j", bot_added: true }).ok, false);
  assert.equal(L.canFullRefund({ product_type: "event", sent: 100 }).ok, false);
});

test("refund parsial per heart (PARTIAL_REFUND:<h>h=Rp<idr>)", () => {
  // Special 500 @120.000, terkirim 200, refund 300 → Rp72.000, qty jadi 200 → selesai
  let r = L.partialRefund({ qty: 500, sent: 200, priceIdr: 120000, heart: 300 });
  assert.deepEqual([r.ok, r.idr, r.newQty, r.done, r.complaint], [true, 72000, 200, true, "partial:300h=72000"]);
  // melebihi sisa ditolak
  assert.equal(L.partialRefund({ qty: 500, sent: 200, priceIdr: 120000, heart: 301 }).ok, false);
  assert.equal(L.partialRefund({ qty: 500, sent: 200, priceIdr: 120000, heart: 0 }).ok, false);
  // dua kali: Reguler 1050 @105.000, sent 500 → refund 250 lalu 300 (harga dasar tetap qty awal)
  r = L.partialRefund({ qty: 1050, sent: 500, priceIdr: 105000, heart: 250 });
  assert.deepEqual([r.idr, r.newQty, r.done], [25000, 800, false]);
  r = L.partialRefund({ qty: 800, sent: 500, priceIdr: 105000, heart: 300, refundedHeart: 250, refundedIdr: 25000 });
  assert.deepEqual([r.idr, r.newQty, r.refundHeart, r.refundIdr, r.done, r.complaint], [30000, 500, 550, 55000, true, "partial:550h=55000"]);
});

test("split (addendum #1): seluruh sisa ke worker B, A dibayar atas kirimannya", () => {
  assert.deepEqual(L.splitPlan({ qty: 1050, sent: 300, currentWorkerDelivered: 300 }), { ok: true, myDone: 300, remaining: 750 });
  assert.equal(L.splitPlan({ qty: 1050, sent: 0, currentWorkerDelivered: 0 }).ok, false); // → Reassign
  assert.equal(L.splitPlan({ qty: 100, sent: 100, currentWorkerDelivered: 100 }).ok, false);
  // split kedua (A→B→C): B baru kirim 200 dari total sent 500
  assert.deepEqual(L.splitPlan({ qty: 1050, sent: 500, currentWorkerDelivered: 200 }), { ok: true, myDone: 200, remaining: 550 });
  const now = wib("2026-12-12 10:00");
  assert.deepEqual(L.reassignPatch({ product_type: "reguler", queue_status: "expired" }, "B", now, { split: true }), { worker_id: "B", queue_status: "running" });
});

test("reassign: instant reset start (deadline baru), reguler reset bot", () => {
  const now = wib("2026-12-12 10:00");
  assert.deepEqual(L.reassignPatch({ product_type: "instant", queue_status: "expired" }, "B", now), { worker_id: "B", queue_status: "running", assigned_at: now.toISOString() });
  assert.deepEqual(L.reassignPatch({ product_type: "event", queue_status: "running" }, "B", now), { worker_id: "B", bot_added: false, bot_added_at: null, bot_number: null });
});

test("resign: total utang = Σ saldo positif per bulan", () => {
  const months = [{ balance: 12366 }, { balance: 0 }, { balance: -500 }, { balance: 4000 }];
  assert.equal(L.totalOwed(months), 16366);
});

test("bot reguler: countBots & maxRegulerBots persis lama", () => {
  assert.equal(L.countBots("1-25"), 1);
  assert.equal(L.countBots("1-25, 26-50"), 2);
  assert.equal(L.countBots("1, 3"), 2);
  assert.equal(L.countBots("abc"), 0);
  assert.equal(L.maxRegulerBots(25), 1);
  assert.equal(L.maxRegulerBots(50), 2);
});

test("konsistensi & util", () => {
  assert.deepEqual(L.consistencyIssues({ qty: 150, sent: 150, queue_status: "running", worker_id: "j" }, 150, "active"), ["sent = qty tapi belum done"]);
  assert.deepEqual(L.consistencyIssues({ qty: 150, sent: 100, queue_status: "running", worker_id: "j" }, 75, "resigned"), ["Σdeliveries 75 ≠ sent 100", "worker resigned"]);
  // port persis normalizeContact lama: '@' dipertahankan, 62/0 di depan dibuang
  assert.equal(L.normContact("0812-3456-7890"), "81234567890");
  assert.equal(L.normContact("+62 812 3456 7890"), "81234567890");
  assert.equal(L.normContact(" @Skyra_Store "), "@skyra_store");
  assert.equal(L.monthKeyWib(wib("2026-12-01 00:30")), "2026-12");
  assert.equal(L.isPreorderDue({ queue_status: "preorder", event_start: wib("2026-12-04 15:01") }, wib("2026-12-04 15:02")), true);
  assert.equal(L.isPreorderDue({ queue_status: "preorder", event_start: wib("2026-12-04 15:01") }, wib("2026-12-04 15:00")), false);
});

test("payroll Oktober 2026 sistem lama direproduksi persis (John/Sasa/Cyha)", () => {
  const { recs, logs, rates, statusLog, finance } = loadOct();
  const orders = Object.fromEntries(recs.map((r) => [r.record, r]));
  const expected = { John: 2206393, Sasa: 593151, Cyha: 65187 };
  for (const [w, want] of Object.entries(expected)) {
    const rows = L.legacyWageRows(w, logs, { orders, rates, statusLog });
    const p = L.legacyPayrollMonthly(rows, finance.filter((f) => f.worker === w))["2026-10"];
    assert.equal(Math.round(p.total), want, w);
    assert.equal(Math.round(p.balance), 0, `${w} lunas`);
  }
  // Rincian: John kirim 2.199.860 + bonus 6.533; Sasa 685.651 − potongan 92.500; Cyha tanpa WorkerRates
  // → baris "Migrated - prev month" (rate 0) dibayar 0 tapi tetap memakan kuota qty.
  const john = L.legacyPayrollMonthly(L.legacyWageRows("John", logs, { orders, rates, statusLog }))["2026-10"];
  assert.equal(Math.round(john.delivery), 2199860);
  // wage_idr per baris → payrollMonthly baru (source migrated) memberi angka yang sama
  const rows = L.legacyWageRows("Sasa", logs, { orders, rates, statusLog }).map((r, i) => ({
    id: i, order_id: r.record, delivered_at: logs[r.idx].time, amount: r.amount, wage_idr: r.wage, status: "sent", source: "migrated", product_type: r.product === "other" ? "reguler" : r.product,
  }));
  const fin = finance.filter((f) => f.worker === "Sasa").map((f) => ({ month: "2026-10-01", kind: f.kind, amount_idr: f.amount_idr }));
  const oct = L.payrollMonthly(rows, fin).find((m) => m.monthKey === "2026-10");
  assert.equal(oct.total, 593151);
  assert.equal(oct.state, "full");
});

test("klasifikasi log lama: kiriman vs log mentah (Adjustment tidak dibayar)", () => {
  const c = (record, product, status, amount = 25) => L.classifyLegacyLog({ record, product, status, amount });
  assert.deepEqual(c("A", "Heart Reguler", "Delivered"), { table: "delivery", status: "sent", kind: "delivered" });
  assert.deepEqual(c("A", "Heart Reguler", "Partial Received (was 25)", 10), { table: "delivery", status: "sent", kind: "partial_received" });
  assert.deepEqual(c("A", "Heart Reguler", "Bonus - manual add"), { table: "delivery", status: "bonus", kind: "bonus" });
  assert.deepEqual(c("A", "Heart Reguler", "Migrated - day 3"), { table: "delivery", status: "legacy", kind: "legacy" });
  assert.equal(c("A", "Heart Reguler", "Adjustment - Partial Received", -15).kind, "adjustment");
  assert.equal(c("A", "Heart Reguler", "Note: hi", 0).kind, "note");
  assert.equal(c("A", "Pause Toggle", "Paused (banwave)", 0).kind, "pause_toggle");
  assert.equal(c("A", "Heart Reguler", "Reassigned: John → Sasa", 0).kind, "reassign");
  assert.equal(c("A", "Heart Event", "Bot Added", 0).kind, "bot_added");
  assert.equal(c("A", "Heart Instant", "Full refund Rp 20.000", 0).kind, "refund");
  assert.equal(c("SYSTEM", "Worker Status", "Banwave", 0).kind, "worker_status");
  assert.equal(c("SYSTEM", "Banwave Auto-Pause", "Auto-paused 3 orders", 3).kind, "banwave");
});

test("notes lama → kolom (Pay, channel, RETURNING, REORDER, SPLIT, PRE/END)", () => {
  const n = L.parseLegacyNotes("[Instagram] Pay:PayPal [RETURNING -2.5%] [REORDER:ABCD-011226-XY12] tolong cepat [SPLIT:John:300]");
  assert.deepEqual(
    [n.channel_tag, n.payment_method_legacy, n.returning_discount_pct, n.reorder_record, n.split_history, n.customer_note],
    ["Instagram", "PayPal", 2.5, "ABCD-011226-XY12", [{ from: "John", my_done: 300 }], "tolong cepat"],
  );
  const e = L.parseLegacyNotes("Pay:QRIS Double Heart Event | Double 7-Days | [PRE:2026-12-04 15:01] | [END:2026-12-18T15:00]");
  assert.deepEqual([e.payment_method_legacy, e.preorder_at, e.event_end], ["QRIS", "2026-12-04 15:01", "2026-12-18T15:00"]);
  assert.equal(L.parseLegacyNotes("[Migrated]").customer_note, null);
});

test("worker lama → heart_workers (open_event dari Event Status)", () => {
  const sasa = L.mapLegacyWorker({ name: "Sasa", instantLimit: "5", specialLimit: "0", regulerLimit: "75", instant: "Open", special: "Close", reguler: "Open", status: "Active", eventStatus: "Close" });
  assert.deepEqual(sasa, { name: "Sasa", limit_instant: 5, limit_special: 0, limit_reguler: 75, open_instant: true, open_special: false, open_reguler: true, open_event: false, status: "active" });
  assert.equal(L.mapLegacyWorker({ name: "John", eventStatus: "" }).open_event, true);
});

test("autoCancelUnpaid ditunda: HEART_UNPAID_CANCEL_MIN", () => {
  assert.equal(L.unpaidCancelMinutes({}), null);
  assert.equal(L.unpaidCancelMinutes({ HEART_UNPAID_CANCEL_MIN: "0" }), null);
  assert.equal(L.unpaidCancelMinutes({ HEART_UNPAID_CANCEL_MIN: "1440" }), 1440);
  assert.equal(L.LEGACY_UNPAID_CANCEL_MIN, 1440);
});

test("payroll baru: baris migrated tidak di-cap ulang, live tetap di-cap", () => {
  const rows = [
    { id: 1, order_id: "a", delivered_at: wib("2026-12-01 10:00"), amount: 150, wage_idr: 10500, status: "legacy", source: "migrated", product_type: "reguler" },
    { id: 2, order_id: "a", delivered_at: wib("2026-12-02 10:00"), amount: 25, wage_idr: 1750, status: "sent", source: "live", product_type: "reguler", order_qty: 150 },
    { id: 3, order_id: "b", delivered_at: wib("2026-12-02 10:00"), amount: 25, wage_idr: 1750, status: "sent", source: "live", product_type: "reguler", order_qty: 150, order_source: "migrated" },
  ];
  const [dec] = L.payrollMonthly(rows);
  assert.equal(dec.delivery, 10500); // live di order a sudah lewat qty (cap) → 0; order b tipe Migrated → 0
});
