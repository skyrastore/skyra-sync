// Joki Tahap A — tes migrasi data lama (data SINTETIS, tanpa data pembeli).
import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../src/joki/migrate.js";
import * as LG from "../src/joki/legacy.js";
import * as JL from "../src/joki/logic.js";
import { JOKI_DECISIONS } from "../src/joki/migrate-decisions.js";
import { snapshot, FIXTURE_DECISIONS, orderRow } from "./fixtures/joki-snapshot.js";

const build = (s = snapshot(), d = FIXTURE_DECISIONS) => M.buildMigration(s, { decisions: d, now: "2026-10-20T00:00:00Z" });
const others = () => LG.otherServiceNames(snapshot().PriceList);

test("parser item: pisah ' + ' (kurung dihormati), qty 'Nx', cocok PriceList, tidak cocok → flag", () => {
  const cat = M.priceCatalog(snapshot().PriceList.slice(1).map((v, i) => ({ row: i + 2, v })));
  assert.deepEqual(LG.splitProduct("1 Week CR Extra (Eden 1x + WLR 1x) 2x + Shard Run 5x"), ["1 Week CR Extra (Eden 1x + WLR 1x) 2x", "Shard Run 5x"]);
  const items = M.parseItems("1 Week CR Extra (Eden 1x + WLR 1x) 2x + Shard Run 5x + In Rush Eden Run", cat);
  assert.deepEqual(items.map((i) => [i.service, i.qty, i.category, i.days, i.unit_idr]), [
    ["1 Week CR Extra (Eden 1x + WLR 1x)", 2, "candle_run", 7, 55000],
    ["Shard Run", 5, "other", null, 2000],
    ["In Rush Eden Run", 1, "in_rush", 1, 10000],
  ]);
  assert.equal(items[0].sku, "joki-sky-1-week-cr-extra-eden-1x-wlr-1x");
  const odd = M.parseItems("Reborn Eden 2x + Eden Run", cat);
  assert.deepEqual(odd[0], { service: "Reborn Eden", category: null, qty: 2, days: null, unit_idr: null, unit_usd: null, sku: null, unmatched: true });
  // layanan slot (port parseServicesFromProduct)
  assert.deepEqual(LG.parseServicesFromProduct("1 Month CR Extra (Eden 4x + WLR 4x) 2x + Daily Quest 3x", others()), { Eden: 8, WLR: 8, CR: 60, "Daily Quest": 3 });
  assert.deepEqual(LG.parseServicesFromProduct("In Rush 1 Week CR Grey", others()), { CR: 7 });
  assert.deepEqual(LG.parseServicesFromProduct("Light Spirit Easy + Light Spirit Hard", others()), { "Light Spirit Easy": 1, "Light Spirit Hard": 1 });
  assert.equal(LG.calcProductRate("1 Day CR Grey 3x + 1 Week CR Grey", LG.workerRatesFromTab(snapshot().WorkerRates)), 53000);
  assert.deepEqual(M.parseGifts("1 Day CR Grey x3 + Shard Run x3"), [{ name: "1 Day CR Grey", qty: 3 }, { name: "Shard Run", qty: 3 }]);
  assert.equal(JL.giftLabel(M.parseGifts("1 Day CR Grey x3 + Shard Run")), "1 Day CR Grey x3 + Shard Run x1");
});

test("tag Notes: Sched, INRUSH, GIFT, REORDER, EX, SPLIT, VC, RUSH, Pay, kanal → sisa = customer_note", () => {
  const t = M.parseNotes("[REORDER:JK-A-010126-XXXX] [Sched:before] [INRUSH] [GIFT:1 Day CR Grey x3 + Shard Run x3] [VC:HEMAT-10%] [Instagram] Pay:PayPal tolong   cepat ya [EX:Bayu,Ciel] [SPLIT:Elia:3/7] [RUSH:2]");
  assert.equal(t.reorder, "JK-A-010126-XXXX");
  assert.equal(t.schedule, "before");
  assert.equal(t.inrush, true);
  assert.equal(t.gift, "1 Day CR Grey x3 + Shard Run x3");
  assert.deepEqual(t.voucher, { code: "HEMAT", pct: 10 });
  assert.equal(t.channel, "Instagram");
  assert.equal(t.pay, "PayPal");
  assert.deepEqual(t.ex, ["Bayu", "Ciel"]);
  assert.deepEqual(t.split, [{ raw: "Elia:3/7", worker: "Elia", slots_done: 3, slots_total: 7 }]);
  assert.equal(t.rush, 2);
  assert.equal(t.customer_note, "tolong cepat ya");
  assert.equal(M.parseNotes("Pay:QRIS").customer_note, null);
  assert.equal(M.parseNotes("[Sched:after] Pay:QRIS").schedule, "after");
  assert.equal(M.parseNotes("Pay:QRIS").schedule, null);
});

test("pemetaan status & complaint (gagal keras untuk nilai tak dikenal)", () => {
  assert.deepEqual(M.mapStatus("Paid", "Completed", true), { status: "done", queue: "done" });
  assert.deepEqual(M.mapStatus("Paid", "Running", true), { status: "fulfilling", queue: "running" });
  assert.deepEqual(M.mapStatus("Paid", "Running", false), { status: "fulfilling", queue: "waiting" });
  assert.deepEqual(M.mapStatus("Paid", "Pending", false), { status: "fulfilling", queue: "waiting" });
  assert.deepEqual(M.mapStatus("Paid", "Cancelled", true), { status: "cancelled", queue: "cancelled" });
  assert.deepEqual(M.mapStatus("Unpaid", "Cancelled", true), { status: "cancelled", queue: "cancelled" });
  assert.deepEqual(M.mapStatus("Unpaid", "Waiting Payment", true), { status: "expired", queue: "cancelled" });
  assert.throws(() => M.mapStatus("Unpaid", "Running", true), /Unpaid × Running/);
  assert.throws(() => M.mapStatus("Paid", "Waiting Payment", true), /Paid × Waiting Payment/);
  assert.throws(() => M.mapStatus("Lunas", "Completed", true), /Payment lama tidak dikenal/);
  assert.deepEqual(M.mapComplaint("REFUND"), { complaint: "refund", refund_meta: null });
  assert.deepEqual(M.mapComplaint('REFUND_REQUEST:{"reason":"x","bank":"BCA","account":"1"}'), { complaint: "refund_request", refund_meta: { reason: "x", bank: "BCA", account: "1" } });
  assert.deepEqual(M.mapComplaint("REFUND_REJECTED"), { complaint: "refund_rejected", refund_meta: null });
  assert.throws(() => M.mapComplaint("KOMPLAIN"), /Complaint lama tidak dikenal/);
});

test("rencana: order, worker, kredensial dibuang, friend code, rush, promo, reorder, catatan worker", () => {
  const p = build();
  const o = Object.fromEntries(p.orders.map((x) => [x.custom_data.legacy_record_id, x]));
  const j = Object.fromEntries(p.jskyOrders.map((x) => [x.legacy_record_id, x]));
  assert.equal(p.orders.length, 10);
  const recOf = (k) => Object.keys(o).find((r) => r.startsWith(`JK-${k}-`));
  assert.deepEqual(["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "III", "JJJ"].map((k) => o[recOf(k)].status), ["done", "fulfilling", "cancelled", "cancelled", "expired", "fulfilling", "done", "fulfilling", "done", "done"]);
  assert.equal(j["JK-HHH-081026-0008"].queue_status, "waiting");
  assert.equal(j["JK-BBB-021026-0002"].queue_status, "running");
  assert.ok(o["JK-CCC-031026-0003"].refunded_at);
  assert.equal(o["JK-CCC-031026-0003"].email, "cici@example.com");
  assert.equal(o["JK-CCC-031026-0003"].payment_method, "legacy_wise");
  assert.equal(o["JK-BBB-021026-0002"].phone, "@budi_ig");
  assert.equal(j["JK-BBB-021026-0002"].contact_type, "Instagram");
  assert.equal(j["JK-BBB-021026-0002"].reorder_of, M.legacyUuid("JK-AAA-011026-0001"));
  assert.deepEqual(j["JK-BBB-021026-0002"].promo_gifts, [{ name: "1 Day CR Grey", qty: 3 }, { name: "Shard Run", qty: 3 }]);
  assert.equal(o["JK-EEE-051026-0005"].paid_at, null);
  assert.match(o["JK-AAA-011026-0001"].order_code, /^JKS-20261001-[0-9A-F]{6}$/);
  assert.equal(o["JK-AAA-011026-0001"].supplier_sku, "joki-sky-1-week-cr-grey");
  assert.equal(o["JK-CCC-031026-0003"].supplier_sku, null); // multi-layanan
  // In Rush
  assert.deepEqual([j["JK-FFF-061026-0006"].inrush, j["JK-FFF-061026-0006"].rush_bonus_idr, j["JK-FFF-061026-0006"].rush_count], [true, 10000, 2]);
  // voucher & split
  assert.deepEqual([j["JK-GGG-071026-0007"].voucher_code, j["JK-GGG-071026-0007"].voucher_pct, j["JK-GGG-071026-0007"].voucher_disc_idr], ["HEMAT", 10, 1500]);
  assert.equal(o["JK-GGG-071026-0007"].subtotal_idr, 15000);
  assert.equal(j["JK-III-091026-0009"].split_worker_name, "Elia");
  assert.deepEqual(j["JK-JJJ-100926-0010"].refund_meta, { reason: "lama", bank: "BCA", account: "123" });
  // login & kredensial
  assert.equal(j["JK-DDD-041026-0004"].login_method, "gandeng");
  assert.equal(j["JK-DDD-041026-0004"].friend_code, "ABCD-EFGH-IJKL");
  assert.equal(j["JK-AAA-011026-0001"].login_method, "login");
  assert.equal(j["JK-AAA-011026-0001"].login_platform, "Google");
  assert.equal(j["JK-AAA-011026-0001"].legacy_raw.values.Credentials, "[dibuang]");
  assert.equal(p.flags.credentials_dropped, 9);
  const blob = JSON.stringify(p);
  assert.ok(!blob.includes("Google||"), "string Credentials lama tidak boleh ikut");
  assert.ok(!/"(password|pass|pwd)"/i.test(blob));
  // catatan worker (Type=note) → worker_note
  assert.equal(j["JK-AAA-011026-0001"].worker_note, "Terima kasih sudah order!");
  assert.equal(j["JK-AAA-011026-0001"].customer_note, "tolong ya");
  assert.deepEqual(j["JK-AAA-011026-0001"].legacy_raw.tags.ex, ["Elia"]);
  // worker: aktif dari JokiWorkers, Ciel historis → resigned
  const w = Object.fromEntries(p.workers.map((x) => [x.name, x]));
  assert.deepEqual([w.Bayu.status, w.Bayu.open_inrush, w.Elia.open_inrush, w.Arta.work_status, w.Arta.open_other], ["active", false, true, "holiday", false]);
  assert.equal(w.Ciel.status, "resigned");
  assert.equal(w.Ciel.resigned_at, "2026-09-24T03:46:18.000Z");
  // deterministik
  assert.deepEqual(build().orders.map((x) => x.order_code), p.orders.map((x) => x.order_code));
});

test("JOKI_PROOF → jsky_proofs: BONUS:, day, nama layanan lama, note, yatim", () => {
  const p = build();
  assert.equal(p.proofs.length, 27); // 28 foto − 1 yatim
  const bonus = p.proofs.filter((x) => x.is_bonus);
  assert.deepEqual(bonus.map((x) => x.service).sort(), ["1 Day CR Grey", "Shard Run"]);
  assert.ok(p.proofs.every((x) => Number.isInteger(x.day) && x.legacy_url && x.legacy_key.startsWith("JOKI_PROOF:")));
  assert.equal(p.flags.non_photo_rows.note, 1);
  assert.equal(p.flags.legacy_service_slots, 1); // "Reborn Eden" di order "Eden Run + WL Collection"
  assert.deepEqual(p.flags.skipped_orphan_proofs.map((x) => x.record), ["JK-ZZZ-010926-9999"]);
  // tanpa keputusan owner → gagal keras
  assert.throws(() => M.buildMigration(snapshot()), /JK-ZZZ-010926-9999 yang tidak ada .* butuh keputusan owner/);
  assert.throws(() => build(snapshot(), { skipOrphanProofs: [{ record: "JK-ZZZ-010926-9999", rows: 2 }] }), /dikonfirmasi 2/);
  assert.throws(() => build(snapshot(), { skipOrphanProofs: [...FIXTURE_DECISIONS.skipOrphanProofs, { record: "JK-NOPE", rows: 1 }] }), /bukan bukti yatim/);
  // Day bukan angka (slot phantom lama) → day null + legacy_day, tetap ikut payroll/slot
  const s = snapshot();
  s.JOKI_PROOF[1][7] = "Bonus";
  const p2 = build(s);
  const ph = p2.proofs.find((x) => x.legacy_row === 2);
  assert.deepEqual([ph.day, ph.legacy_day], [null, "Bonus"]);
  assert.equal(M.verify(s, p2).ok, true);
});

test("payroll: port getPayrollMonthlyJoki = hitung ulang data baru, angka manual", () => {
  const s = snapshot();
  const p = build(s);
  const v = M.verify(s, p);
  assert.equal(v.payroll.diffs.length, 0, JSON.stringify(v.payroll.diffs.slice(0, 3)));
  const m = (w, k) => v.payroll.new[w].find((x) => x.monthKey === k);
  // Bayu Okt: A 5/7×35000=25000 + B 1/38×175000=4605 + G 10000 + I (split, worker utama) 12000; C refund & E unpaid dilewati
  assert.deepEqual([m("Bayu", "2026-10").delivery, m("Bayu", "2026-10").bonus, m("Bayu", "2026-10").deduction, m("Bayu", "2026-10").total, m("Bayu", "2026-10").paid], [51605, 17000, 5000, 63605, 25000]);
  // Elia Okt: A 2/7 = 10000 + B (worker utama, sisa slot) round(175000×37/38)=170395 + F 22000 (rush 10000 info); I split → 0
  assert.deepEqual([m("Elia", "2026-10").delivery, m("Elia", "2026-10").rush, m("Elia", "2026-10").paid], [202395, 10000, 10000]);
  assert.equal(m("Elia", "2026-10").delivery + m("Bayu", "2026-10").delivery - 25000 - 10000 - 10000 - 12000 - 22000, 175000); // B terbagi utuh
  assert.deepEqual([m("Ciel", "2026-09").delivery, m("Ciel", "2026-09").payment, m("Ciel", "2026-09").total], [1000, 1000, 1000]);
  // pendingRefunds port persis: "REFUND_REQUEST:{json}" tidak dihitung kode lama; permintaan terbuka tetap terlihat
  assert.deepEqual([m("Ciel", "2026-09").pendingRefunds, m("Ciel", "2026-09").pendingRefundRequests], [0, 1]);
  const s3 = snapshot();
  s3.JOKI_ORDERS.find((r) => r[0] === "JK-JJJ-100926-0010")[11] = "REFUND_REQUEST";
  const v3 = M.verify(s3, build(s3));
  assert.equal(v3.payroll.diffs.length, 0);
  assert.equal(v3.payroll.legacy.Ciel.find((x) => x.monthKey === "2026-09").pendingRefunds, 1);
  assert.equal(v3.payroll.new.Ciel.find((x) => x.monthKey === "2026-09").pendingRefunds, 1);
  // "REFUND_REQUEST:null" → 0 persis seperti kode lama (bandingkan string utuh)
  const s4 = snapshot();
  s4.JOKI_ORDERS.find((r) => r[0] === "JK-JJJ-100926-0010")[11] = "REFUND_REQUEST:null";
  const p4 = build(s4);
  assert.deepEqual(p4.jskyOrders.find((x) => x.legacy_record_id === "JK-JJJ-100926-0010").refund_meta, { raw: "null" });
  const v4 = M.verify(s4, p4);
  assert.equal(v4.payroll.diffs.length, 0);
  assert.equal(v4.payroll.legacy.Ciel.find((x) => x.monthKey === "2026-09").pendingRefunds, 0);
  assert.equal(v4.payroll.new.Ciel.find((x) => x.monthKey === "2026-09").pendingRefunds, 0);
  assert.deepEqual(M.mapComplaint("REFUND_REQUEST:rusak{"), { complaint: "refund_request", refund_meta: { raw: "rusak{" } });
  assert.deepEqual([m("Arta", "2026-10").withdraw, m("Arta", "2026-10").total], [2000, 0]);
  // baris finance tanpa tanggal: dilewati keduanya (dicatat sebagai flag)
  assert.equal(p.flags.skipped_finance.length, 1);
  // pembanding benar-benar sensitif: ubah satu foto → selisih
  const p2 = build();
  p2.proofs.find((x) => x.legacy_row === 2).worker_name = "Bayu";
  assert.ok(M.verify(s, p2).payroll.diffs.length > 0);
});

test("slot per order: getSlotsForOrder lama = slot dari data baru; auto-complete", () => {
  const s = snapshot();
  const p = build(s);
  const v = M.verify(s, p);
  assert.equal(v.slots.mismatch.length, 0);
  const model = M.planModel(p);
  const b = model.orders.find((x) => x.legacy_record_id === "JK-BBB-021026-0002");
  const sl = JL.slotsForOrder(b, model.proofs.filter((x) => x.order_id === b.order_id), model.others);
  assert.deepEqual(sl.services.map((x) => [x.service, x.total, x.uploaded]), [["Eden", 4, 1], ["WLR", 4, 0], ["CR", 30, 11]]);
  assert.deepEqual(sl.bonusServices.map((x) => [x.service, x.total, x.uploaded]), [["1 Day CR Grey", 3, 1], ["Shard Run", 3, 1]]);
  assert.equal(JL.allSlotsFilled(sl), false);
  const a = model.orders.find((x) => x.legacy_record_id === "JK-AAA-011026-0001");
  assert.equal(JL.allSlotsFilled(JL.slotsForOrder(a, model.proofs.filter((x) => x.order_id === a.order_id), model.others)), true);
  // canDeleteByTime (reset 14:00 WIB)
  const now = new Date("2026-10-10T08:00:00Z"); // 15:00 WIB
  assert.equal(LG.canDeleteByTime(new Date("2026-10-10T07:30:00Z"), now, 14), true); // 14:30 WIB
  assert.equal(LG.canDeleteByTime(new Date("2026-10-10T06:30:00Z"), now, 14), false); // 13:30 WIB
});

test("rekonsiliasi sheet → rencana: semua selisih 0; angka expected", () => {
  const s = snapshot();
  const p = build(s);
  for (const r of M.reconcile(s, p)) assert.equal(r.diff, 0, `${r.name}: ${JSON.stringify(r.want)} vs ${JSON.stringify(r.got)}`);
  assert.equal(p.expected.running, 2);
  assert.equal(p.expected.sum_price_idr, 341500);
  assert.equal(p.expected.sum_worker_cost, 275000);
  assert.deepEqual(p.expected.queue_by_status, { done: 4, running: 2, cancelled: 3, waiting: 1 });
  assert.equal(p.expected.finance, 6);
  // Archive_JokiOrders (header sama) ikut dimigrasi
  const s2 = snapshot();
  s2.Archive_JokiOrders.push(orderRow({ Record: "JK-ARC-010326-0001", Time: "01/03/2026 10:00:00", Customer: "Arsip", Contact: "62810", Product: "Eden Run", LoginMethod: "Via Login", LoginPlatform: "Google", Credentials: "Google||***", Payment: "Paid", Worker: "Bayu", Status: "Completed", Notes: "Pay:QRIS", Updated: "02/03/2026 10:00:00", PriceIDR: 5000, WorkerCost: 3000 }));
  const p2 = build(s2);
  assert.equal(p2.orders.length, 11);
  assert.equal(M.reconcile(s2, p2).filter((r) => r.diff !== 0).length, 0);
});

test("gagal keras: header berubah, record dobel, worker/tipe tidak dikenal, waktu rusak", () => {
  const s1 = snapshot();
  s1.JOKI_ORDERS[0][10] = "State";
  assert.throws(() => build(s1), /JOKI_ORDERS: header kolom 11 = "State"/);
  const s2 = snapshot();
  s2.JOKI_ORDERS.push([...s2.JOKI_ORDERS[1]]);
  assert.throws(() => build(s2), /Record dobel/);
  const s3 = snapshot();
  s3.JOKI_ORDERS[1][9] = "Siapa";
  assert.throws(() => build(s3), /worker "Siapa" tidak ada di JokiWorkers maupun ResignAudit/);
  const s4 = snapshot();
  s4.JokiFinance[1][2] = "Hadiah";
  assert.throws(() => build(s4), /tipe "Hadiah"/);
  const s5 = snapshot();
  s5.JOKI_ORDERS[1][1] = "kemarin";
  assert.throws(() => build(s5), /waktu tidak valid/);
  const s6 = snapshot();
  s6.JOKI_ORDERS[1][5] = "Via Telepati";
  assert.throws(() => build(s6), /LoginMethod/);
  const s7 = snapshot();
  s7.JOKI_ORDERS[1][13] = "Pay:Bitcoin";
  assert.throws(() => build(s7), /Pay:Bitcoin/);
  const s8 = snapshot();
  s8.JokiWorkers[1][1] = "Mogok";
  assert.throws(() => build(s8), /status "Mogok"/);
});

test("keputusan owner: usulan belum dikonfirmasi (commit ditolak skrip), isi tercatat", () => {
  assert.equal(JOKI_DECISIONS.confirmedAt, null);
  assert.deepEqual(JOKI_DECISIONS.skipOrphanProofs, [
    { record: "JK-SKYR-080526-6I1W", rows: 1 },
    { record: "JK-TEST-140526-4A5Z", rows: 2 },
  ]);
});

test("stagePayload: tanpa kolom bantu, seed SQL = PriceList/WorkerRates/PromoRules fixture", async () => {
  const p = build();
  const pl = M.stagePayload(p);
  assert.ok(pl.proofs.every((x) => !("record" in x)));
  assert.ok(pl.workers.every((x) => !("legacy_status" in x)));
  assert.equal(pl.products.length, 22);
  assert.equal(pl.rates.length, 22);
  assert.equal(pl.promo_rules.length, 4);
  assert.deepEqual(pl.expected, [p.expected]);
  // seed 2026121501 harus identik dengan konfigurasi (nama, sku, harga, hari, tarif)
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
  const f = path.join(dir, "migrations/2026121501_jsky_core.sql");
  if (!fs.existsSync(f)) return;
  const sql = fs.readFileSync(f, "utf8");
  for (const it of pl.products) {
    const usd = String(it.usd_price);
    assert.ok(sql.includes(`('${it.name}', '${it.category}', ${it.amount ?? "null"}, ${it.price_idr}, ${usd}, '${it.notes}', ${it.sort_order}, '${it.supplier_sku}')`), `seed produk ${it.name}`);
  }
  for (const r of pl.rates) assert.ok(sql.includes(`('${r.service}', ${r.rate_idr})`), `seed tarif ${r.service}`);
  for (const r of pl.promo_rules) assert.ok(sql.includes(`('${r.rule_id}', '${r.trigger_service}', ${r.trigger_qty}, '${JSON.stringify(r.gifts)}', true, '${r.start_date}', '${r.end_date}', null)`), `seed promo ${r.rule_id}`);
});

// ── QC: kredensial di teks bebas (Notes, Feedback, catatan worker/finance) ──
import * as R from "../src/joki/redact.js";
test("detektor kredensial: email+pw, 'pw: …', 'user/pass', token berangka; kalimat biasa lolos", () => {
  for (const s of ["Login gmail ana@gmail.com dan pw rahasia", "email: a@b.co pass: x", "pw: abc", "pw:abc", "Password=Abc12", "user/pass ada di DM", "a@b.com / s3cret", "kata sandi baru Sky2024!", "pw nya Rahasia99", "akun/sandi via WA", "pin akun 1234"]) assert.equal(R.looksLikeCredential(s), true, s);
  // QC ulang 14/12: enam contoh yang dulu lolos
  for (const s of ["Password akun steam: Bintang.88", "the password is: sunflowerz", "passwordnya bungamawar", "sandi kucingmanis", "username budi123 password qwerty", "my pass is sunflower"]) assert.equal(R.looksLikeCredential(s), true, s);
  // Utamakan aman: kata kunci yang masih diikuti token apa pun ikut diredaksi (termasuk kalimat biasa)
  for (const s of ["Idk if the password is correct", "tolong jangan ganti password ya kak", "kak passnya nanti aku kirim lewat wa"]) assert.equal(R.looksLikeCredential(s), true, s);
  // Lolos: kata lain yang hanya mengandung hurufnya, kata kunci di akhir kalimat / hanya diikuti kata pengisi
  for (const s of ["passage of time", "bypass the gate", "compass rose", "lupa password", "lupa password. besok main jam 5", "jangan ganti password akun", "password?", "main pas sore aja", "ana@gmail.com", "Pay:QRIS [Sched:after]", ""]) assert.equal(R.looksLikeCredential(s), false, s);
  assert.deepEqual(R.findCredentialStrings({ a: "ok", b: ["x", { c: "pw: abc123" }], legacy_url: "data:image/png;base64,9pw==" }), ["b[1].c"]);
});

test("redaksi kredensial: Notes/Feedback/catatan worker/finance diganti, dicatat tanpa isi, angka tetap cocok", () => {
  const s = snapshot();
  const SECRET = "Rahasia#2026";
  s.JOKI_ORDERS[1][13] = `[Sched:before] Pay:QRIS Login gmail ana.sky@gmail.com dan pw ${SECRET} [EX:Elia]`;
  s.JOKI_ORDERS[2][18] = `makasih, user/pass ganti aja ya: budi / ${SECRET}`;
  s.JOKI_PROOF.find((r) => r[5] === "note")[4] = `email baru ana.sky@gmail.com pw ${SECRET}`;
  s.JOKI_PROOF[1][4] = `pw: ${SECRET}`;
  s.JokiFinance[1][4] = `bonus (akun password: ${SECRET})`;
  const p = build(s);
  const blob = JSON.stringify(M.stagePayload(p));
  assert.ok(!blob.includes(SECRET), "rahasia tidak boleh ada di data yang ditulis");
  assert.ok(!blob.includes("ana.sky@gmail.com"));
  const j = Object.fromEntries(p.jskyOrders.map((x) => [x.legacy_record_id, x]));
  const a = j["JK-AAA-011026-0001"];
  assert.equal(a.customer_note, R.REDACTED);
  assert.equal(a.legacy_raw.values.Notes, R.REDACTED);
  assert.equal(a.schedule, "before"); // tag tetap terbaca dari teks asli
  assert.deepEqual(a.legacy_raw.tags.ex, ["Elia"]);
  assert.equal(o2(p, "JK-AAA-011026-0001").payment_method, "legacy_qris");
  assert.equal(a.worker_note, R.REDACTED);
  assert.equal(j["JK-BBB-021026-0002"].feedback, R.REDACTED);
  assert.equal(p.proofs.find((x) => x.legacy_row === 2).notes, R.REDACTED);
  assert.equal(p.finance.find((x) => x.legacy_key === "JokiFinance:2").note, R.REDACTED);
  // dicatat tanpa isi
  assert.deepEqual(p.flags.redacted_credentials.map((x) => `${x.ref}:${x.field}`).sort(), ["JK-AAA-011026-0001:Notes", "JK-BBB-021026-0002:Feedback", "JOKI_PROOF:2:Notes", "JOKI_PROOF:9:Notes", "JokiFinance:2:Notes"].sort());
  assert.ok(!JSON.stringify(p.flags).includes(SECRET));
  assert.ok(!p.warnings.join("\n").includes(SECRET));
  // rekonsiliasi & payroll tidak berubah
  assert.equal(M.verify(s, p).ok, true);
  // kolom lain yang tidak diredaksi tetapi berpola kredensial → gerbang terakhir gagal keras
  const s2 = snapshot();
  s2.JOKI_ORDERS[1][20] = `pw: ${SECRET}`; // RatesVersion
  assert.throws(() => build(s2), /kredensial masih terdeteksi setelah redaksi/);
});
const o2 = (p, rec) => p.orders.find((o) => o.custom_data.legacy_record_id === rec);
