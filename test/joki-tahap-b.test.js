// Joki Tahap B — aturan lama (port JokiStore_Automation) + aksi VPS di atas DB nyata
// (PGlite + migrasi 2026121501–04, data SINTETIS). Dilewati bila PGlite / migrasi tidak ada.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

process.env.SUPABASE_URL ||= "http://localhost:1";
process.env.SUPABASE_SERVICE_KEY ||= "test";
process.env.UNIPLAY_API_KEY ||= "test";

const L = await import("../src/joki/logic.js");
const LG = await import("../src/joki/legacy.js");
const C = await import("../src/joki/cred.js");
const N = await import("../src/joki/notify.js");
const A = await import("../src/joki/actions.js");
const API = await import("../src/joki/api.js");
const SH = await import("../src/joki/shadow.js");
const SHEET = await import("../src/joki/sheet.js");
const CRON = await import("../src/joki/cron.js");
const { pgSupabase, memStorage } = await import("./helpers/pg-supabase.js");
const { snapshot, FIXTURE_DECISIONS } = await import("./fixtures/joki-snapshot.js");

const DIR = process.env.JOKI_MIGRATION_DIR || path.resolve(process.cwd(), "../skyra-marketplace/supabase");
let PGlite = null;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {}
const skip = await (await import("./helpers/joki-db-guard.js")).jokiDbSkip("2026121505_jsky_tahap_c.sql");

const KEYS = C.generateKeyPair();
const ENV = { JOKI_CRED_PRIVKEY: KEYS.privateKeyB64, JOKI_ENABLED: "true", PUBLIC_SITE_URL: "https://skyra.id" };
// 15/12/2026 09:00 WIB = 02:00 UTC (sebelum batas In Rush 11:00, sebelum reset 14:00)
const T0 = new Date("2026-12-15T02:00:00Z");

// ═══ Kredensial ═════════════════════════════════════════════
test("kredensial: hybrid RSA-OAEP-256 + AES-256-GCM, oid terikat, rusak → error generik", () => {
  const ct = C.encryptCred({ platform: "Steam", login: "a@b.com", password: "s3cr3t!", oid: "o-1" }, KEYS.publicKeyB64);
  assert.match(ct, /^v1:/);
  assert.equal(C.isCipherText(ct), true);
  assert.doesNotMatch(Buffer.from(ct.slice(3), "base64").toString(), /s3cr3t|a@b\.com/);
  assert.deepEqual(C.decryptCred(ct, { orderId: "o-1", env: ENV }), { platform: "Steam", login: "a@b.com", password: "s3cr3t!" });
  assert.throws(() => C.decryptCred(ct, { orderId: "o-2", env: ENV }), /tidak bisa dibuka/);
  const j = JSON.parse(Buffer.from(ct.slice(3), "base64").toString());
  const bad = Buffer.from(j.ct, "base64");
  bad[0] ^= 1;
  assert.throws(() => C.decryptCred(`v1:${Buffer.from(JSON.stringify({ ...j, ct: bad.toString("base64") })).toString("base64")}`, { env: ENV }), /tidak bisa dibuka/);
  const other = C.generateKeyPair();
  assert.throws(() => C.decryptCred(ct, { env: { JOKI_CRED_PRIVKEY: other.privateKeyB64 } }), /tidak bisa dibuka/);
  assert.throws(() => C.decryptCred("email|||pw", { env: ENV }), /format/);
  assert.throws(() => C.decryptCred(ct, { env: {} }), /belum di-set/);
  // ikatan order WAJIB: orderId diminta tapi oid kosong → ditolak
  const noOid = C.encryptCred({ platform: "Steam", login: "a", password: "b" }, KEYS.publicKeyB64);
  assert.throws(() => C.decryptCred(noOid, { orderId: "o-1", env: ENV }), /tidak bisa dibuka/);
  assert.equal(C.decryptCred(noOid, { env: ENV }).password, "b");
  // rotasi kunci: kunci aktif baru + cadangan JOKI_CRED_PRIVKEY_OLD_* tetap bisa membuka ciphertext lama
  const fresh = C.generateKeyPair();
  const rot = { JOKI_CRED_PRIVKEY: fresh.privateKeyB64, JOKI_CRED_PRIVKEY_OLD_20261215T101530: KEYS.privateKeyB64 };
  assert.equal(C.decryptCred(ct, { orderId: "o-1", env: rot }).password, "s3cr3t!");
  assert.equal(C.decryptCred(C.encryptCred({ login: "n", password: "baru", oid: "o-9" }, null, rot), { orderId: "o-9", env: rot }).password, "baru");
  assert.throws(() => C.decryptCred(ct, { orderId: "o-1", env: { JOKI_CRED_PRIVKEY: fresh.privateKeyB64 } }), /tidak bisa dibuka/);
});

test("kredensial: parse kolom lama, fingerprint HMAC berkunci, purge +7 hari", () => {
  assert.deepEqual(C.parseLegacyCred("Google||a@b.com|||pw1", "Via Login"), { platform: "Google", login: "a@b.com", password: "pw1" });
  assert.deepEqual(C.parseLegacyCred("Steam||Steam||user|||x||y", "Via Login"), { platform: "Steam", login: "user", password: "x||y" });
  assert.deepEqual(C.parseLegacyCred("Nintendo||onlyemail", "Via Login"), { platform: "Nintendo", login: "onlyemail", password: "" });
  assert.equal(C.parseLegacyCred("Via Gandeng||ABCD", "Via Gandeng"), null);
  assert.equal(C.parseLegacyCred("Google||", "Via Login"), null);
  const f1 = C.credFingerprint({ platform: "G", login: "a", password: "b" }, ENV);
  assert.equal(f1, C.credFingerprint({ platform: "G", login: "a", password: "b" }, ENV));
  assert.notEqual(f1, C.credFingerprint({ platform: "G", login: "a", password: "c" }, ENV));
  assert.notEqual(f1, crypto.createHash("sha256").update(JSON.stringify(["G", "a", "b"])).digest("hex"));
  assert.equal(C.purgeAfter("2026-12-01T00:00:00Z"), "2026-12-08T00:00:00.000Z");
});

test("script kunci: .env ditulis tanpa menampilkan kunci privat; kunci publik cocok", async () => {
  const S = await import("../scripts/joki-cred-keys.mjs");
  let t = S.upsertEnv("A=1\nJOKI_CRED_PRIVKEY=old\n", "JOKI_CRED_PRIVKEY", "new");
  assert.equal(t, "A=1\nJOKI_CRED_PRIVKEY=new\n");
  t = S.upsertEnv("A=1", "B", "2");
  assert.equal(t, "A=1\nB=2\n");
  assert.equal(S.publicFromPrivB64(KEYS.privateKeyB64), KEYS.publicKeyB64);
  const at = new Date("2026-12-15T10:15:30Z");
  assert.equal(S.backupKeyName("", at), "JOKI_CRED_PRIVKEY_OLD_20261215T101530");
  assert.equal(S.backupKeyName("JOKI_CRED_PRIVKEY_OLD_20261215T101530=x\n", at), "JOKI_CRED_PRIVKEY_OLD_20261215T101530_2");
  const src = fs.readFileSync(new URL("../scripts/joki-cred-keys.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /console\.log\([^)]*privateKeyB64/);
});

// ═══ Aturan lama (murni) ════════════════════════════════════
test("In Rush window: buka < 11:00 WIB atau ≥ jam reset (_getInRushWindow)", () => {
  const at = (h, m = 0) => new Date(Date.UTC(2026, 11, 15, h - 7, m));
  assert.equal(L.inRushWindow(at(0, 5), 14).open, true);
  assert.equal(L.inRushWindow(at(10, 59), 14).open, true);
  assert.equal(L.inRushWindow(at(10, 30), 14).minutesLeft, 30);
  const c = L.inRushWindow(at(11), 14);
  assert.equal(c.open, false);
  assert.equal(c.reopenMsg, "Buka lagi 14:00 WIB");
  assert.equal(c.minutesLeft, 180);
  assert.equal(L.inRushWindow(at(13, 59), 14).open, false);
  assert.equal(L.inRushWindow(at(14), 14).open, true);
  assert.equal(L.inRushWindow(at(14), 15).open, false); // jam reset dari setting
});

const W = (id, o = {}) => ({ id, name: id.toUpperCase(), status: "active", work_status: "running", open_cr: true, open_other: true, open_inrush: false, ...o });
test("router: round-robin, CR/Other, In Rush STRICT, fallback semua aktif, reorder, pilihan pembeli", () => {
  const ws = [W("b"), W("e", { open_inrush: true }), W("a", { work_status: "holiday" }), W("c", { status: "resigning" })];
  // round-robin global (LAST_JOKI_WORKER) di antara yang buka CR
  assert.equal(L.findWorker(ws, "1 Week CR Grey", false, -1).worker.id, "b");
  assert.equal(L.findWorker(ws, "1 Week CR Grey", false, 0).worker.id, "e");
  assert.equal(L.findWorker(ws, "1 Week CR Grey", false, 1).worker.id, "b");
  // Other ditutup Bayu → hanya Elia
  const ws2 = [W("b", { open_other: false }), W("e")];
  assert.equal(L.findWorker(ws2, "Eden Run", false, 5).worker.id, "e");
  // CR: label mengandung "Candle"
  assert.equal(L.isCR("Candle Run x"), true);
  assert.equal(L.isCR("Eden Run"), false);
  // non-rush tanpa worker buka → semua aktif
  const closed = [W("b", { open_cr: false }), W("e", { open_cr: false })];
  assert.equal(L.findWorker(closed, "1 Day CR Grey", false, -1).worker.id, "b");
  // In Rush strict: tidak ada yang buka → null (tanpa fallback)
  assert.deepEqual(L.findWorker([W("b"), W("e")], "In Rush 1 Day CR Grey", true, -1), { worker: null, reason: "inrush_closed" });
  assert.equal(L.findWorker(ws, "In Rush 1 Day CR Grey", true, -1).worker.id, "e");
  // tanpa worker aktif sama sekali
  assert.equal(L.findWorker([W("a", { work_status: "holiday" })], "Eden Run", false, -1).worker, null);
  // reorder → worker lama (aktif); In Rush harus buka In Rush
  assert.equal(L.routeOrder({ j: { product_label: "Eden Run" }, workers: ws, prevWorkerId: "b" }).kind, "reorder");
  assert.equal(L.routeOrder({ j: { product_label: "In Rush Eden Run", inrush: true }, workers: ws, prevWorkerId: "b" }).worker.id, "e");
  assert.equal(L.routeOrder({ j: { product_label: "Eden Run" }, workers: ws, prevWorkerId: "a" }).kind, "new"); // holiday → normal
  // pilihan pembeli bila buka kategori itu
  assert.deepEqual(L.routeOrder({ j: { product_label: "Eden Run", preferred_worker_id: "e" }, workers: ws, last: 0 }).worker.id, "e");
  assert.equal(L.routeOrder({ j: { product_label: "Eden Run", preferred_worker_id: "e" }, workers: ws2.map((w) => ({ ...w, open_other: w.id === "b" })) }).kind, "new");
});

test("snapshot upah: perservice = calcProductRate; percentage = pct×(harga+voucher−rush)+rush", () => {
  const rates = { "1 Week CR Grey": 35000, "Eden Run": 3000, "In Rush 1 Day CR Grey": 11000 };
  assert.equal(L.costSnapshot({ mode: "perservice", label: "1 Week CR Grey 2x + Eden Run", rates }), 73000);
  assert.equal(L.costSnapshot({ mode: "perservice", label: "In Rush 1 Day CR Grey 2x", rates }), 22000);
  assert.equal(L.costSnapshot({ mode: "percentage", pct: 70, baseIdr: 30000, rushBonus: 10000 }), 24000);
  assert.equal(L.costSnapshot({ mode: "percentage", pct: 0, baseIdr: 10000 }), 7000); // pct tidak valid → 70
  assert.equal(L.ratesVersion(new Date("2026-12-15T02:00:00Z")), "2026-12-15 09:00:00");
});

const CATALOG = [
  { name: "1 Day CR Grey", category: "candle_run", price_idr: 10000, usd_price: 0.75, amount: 1 },
  { name: "1 Week CR Grey", category: "candle_run", price_idr: 45000, usd_price: 3.5, amount: 7 },
  { name: "1 Month CR Grey", category: "candle_run", price_idr: 160000, usd_price: 12.5, amount: 30 },
  { name: "Eden Run", category: "other", price_idr: 5000, usd_price: 0.4, amount: null },
  { name: "Shard Run", category: "other", price_idr: 2000, usd_price: 0.15, amount: null },
  { name: "In Rush 1 Day CR Grey", category: "in_rush", price_idr: 15000, usd_price: 1.25, amount: 1 },
];
const PROMO_ROWS = [
  { rule_id: "GIFTBONUS_WEEKLYGREY", trigger_service: "1 Week CR Grey", trigger_qty: 2, gifts: [{ name: "1 Day CR Grey", qty: 1 }], active: true, start_date: "2026-10-12", end_date: "2027-12-31" },
  { rule_id: "GIFTBONUS_MONTHLYGREY", trigger_service: "1 Month CR Grey", trigger_qty: 1, gifts: [{ name: "1 Day CR Grey", qty: 3 }], active: true, start_date: "2026-10-12", end_date: "2027-12-31" },
  { rule_id: "OFF", trigger_service: "Eden Run", trigger_qty: 1, gifts: [{ name: "Shard Run", qty: 1 }], active: false },
  { rule_id: "OLD", trigger_service: "Eden Run", trigger_qty: 1, gifts: [{ name: "Shard Run", qty: 1 }], active: true, end_date: "2026-01-01" },
];
test("draft order (port submitCombinedJokiOrder): harga server, qty 1–20, In Rush jendela + bonus 5k, promo bundle", () => {
  const rules = L.activeRules(PROMO_ROWS, T0);
  assert.deepEqual(rules.map((r) => r.ruleId), ["GIFTBONUS_WEEKLYGREY", "GIFTBONUS_MONTHLYGREY"]);
  const d = L.buildOrderDraft({ services: [{ name: "1 Week CR Grey", qty: 5 }, { name: "Eden Run" }], catalog: CATALOG, promoRules: rules, now: T0 });
  assert.equal(d.ok, true);
  assert.equal(d.product_label, "1 Week CR Grey 5x + Eden Run");
  assert.equal(d.total_idr, 230000);
  assert.deepEqual(d.promo_gifts, [{ name: "1 Day CR Grey", qty: 2 }]); // floor(5/2)=2
  assert.equal(d.inrush, false);
  const r = L.buildOrderDraft({ services: [{ name: "In Rush 1 Day CR Grey 2x" }], catalog: CATALOG, now: T0 });
  assert.deepEqual([r.inrush, r.rush_count, r.rush_bonus_idr, r.total_idr], [true, 2, 10000, 30000]);
  const closed = L.buildOrderDraft({ services: [{ name: "In Rush 1 Day CR Grey" }], catalog: CATALOG, now: new Date("2026-12-15T05:00:00Z") });
  assert.equal(closed.code, "inrush_closed");
  assert.match(L.buildOrderDraft({ services: [{ name: "Eden Run", qty: 21 }], catalog: CATALOG }).error, /Invalid quantity/);
  assert.match(L.buildOrderDraft({ services: [{ name: "Hack" }], catalog: CATALOG }).error, /Unknown service/);
  assert.match(L.buildOrderDraft({ services: [], catalog: CATALOG }).error, /No services/);
});

test("slot: total per layanan + bonus, validasi upload (port uploadSlot), hapus sebelum reset (canDeleteByTime)", () => {
  const order = { product_label: "1 Week CR Grey + Eden Run", promo_gifts: [{ name: "1 Day CR Grey", qty: 1 }] };
  const others = L.otherServiceNames(["Eden Run"]);
  const slots = L.slotsForOrder(order, [{ service: "CR", day: 1, worker_name: "B", storage_path: "x" }, { service: "1 Day CR Grey", is_bonus: true, day: 1, worker_name: "B", storage_path: "y" }], others);
  assert.deepEqual(slots.services.map((s) => [s.service, s.total, s.uploaded]), [["CR", 7, 1], ["Eden Run", 1, 0]]);
  assert.deepEqual(slots.bonusServices.map((s) => [s.service, s.total, s.uploaded]), [["1 Day CR Grey", 1, 1]]);
  assert.deepEqual(L.slotProgress(slots), { required: 9, done: 2, complete: false });
  const e = (svc, day, isBonus = false) => L.slotUploadError({ order, slots, service: svc, day, isBonus, others });
  assert.equal(e("CR", 2), null);
  assert.match(e("CR", 1), /sudah ada/);
  assert.match(e("CR", 8), /melebihi total slot/);
  assert.match(e("WLR", 1), /tidak cocok/);
  assert.match(e("CR", "Bonus"), /Slot bonus tidak didukung/);
  assert.match(e("CR", 0), /1-999/);
  assert.match(e("1 Day CR Grey", 1, true), /sudah ada untuk bonus/);
  assert.match(e("Shard Run", 1, true), /tidak ditemukan/);
  const at = (d, h, m = 0) => new Date(Date.UTC(2026, 11, d, h - 7, m));
  assert.equal(LG.canDeleteByTime(at(15, 13), at(15, 13, 54), 14), true); // belum lewat reset 14:00
  assert.equal(LG.canDeleteByTime(at(15, 13), at(15, 14, 6), 14), false);
  assert.equal(LG.canDeleteByTime(at(15, 15), at(16, 9), 14), true);
  assert.equal(LG.canDeleteByTime(at(15, 16), at(16, 9), 15), true);
  assert.equal(LG.canDeleteByTime(at(15, 14, 30), at(15, 15, 30), 15), false); // reset 15 dari setting
  assert.equal(LG.canDeleteByTime(at(15, 14, 30), at(15, 14, 50), 15), true);
  assert.equal(L.proofPathValid(L.proofPath("11111111-1111-4111-8111-111111111111", "Eden Run", 1, false, "22222222-2222-4222-8222-222222222222"), "11111111-1111-4111-8111-111111111111", "Eden Run", 1, false), true);
  assert.equal(L.proofPathValid("11111111-1111-4111-8111-111111111111/eden-run/1-x.jpg", "11111111-1111-4111-8111-111111111111", "Eden Run", 1, false), false);
  assert.equal(L.proofPathValid("../etc/passwd", "a", "b", 1, false), false);
});

test("split / refund / kontak / promo rule (port splitOrderJoki, adminForceRefund, requestRefund, _jokiTgMaskContact)", () => {
  const slots = { services: [{ service: "CR", total: 7, uploaded: 3, slots: [] }], bonusServices: [{ total: 1, uploaded: 1 }], bonus: [] };
  assert.deepEqual(L.splitPlan({ j: { worker_id: "a", queue_status: "running" }, slots, rate: 35000, newWorkerId: "b" }), { ok: true, total: 7, done: 3, remaining: 4, amount: 20000 });
  assert.match(L.splitPlan({ j: { worker_id: "a", queue_status: "running", split_worker_id: "c" }, slots, rate: 1, newWorkerId: "b" }).reason, /split/);
  assert.match(L.splitPlan({ j: { worker_id: "a", queue_status: "running" }, slots: { services: [{ total: 7, uploaded: 0 }] }, rate: 1, newWorkerId: "b" }).reason, /Reassign/);
  assert.match(L.splitPlan({ j: { worker_id: null, queue_status: "running" }, slots, rate: 1 }).reason, /Belum ada worker/);
  const order = { paid_at: "x", status: "fulfilling", payment_method: "qris_gopay" };
  assert.equal(L.fullRefundBlock({ order, j: { queue_status: "running" }, slots: { services: [{ uploaded: 0 }] } }), null);
  assert.match(L.fullRefundBlock({ order, j: { queue_status: "running" }, slots }), /sudah mulai \(3/);
  assert.match(L.fullRefundBlock({ order: { ...order, status: "done" }, j: { queue_status: "done" }, slots }), /Completed/);
  // Owner 17/12/2026: PayPal bisa refund; Wise / legacy tetap tidak.
  assert.equal(L.buyerRefundBlock({ order: { ...order, payment_method: "paypal" }, j: { queue_status: "running" }, slots: { services: [] } }), null);
  assert.equal(L.buyerRefundBlock({ order: { ...order, payment_method: "wise" }, j: { queue_status: "running" }, slots: { services: [] } }), "Wise payments are non-refundable.");
  assert.match(L.buyerRefundBlock({ order: { ...order, payment_method: "legacy_paypal" }, j: { queue_status: "running" }, slots: { services: [] } }), /handled by admin/);
  assert.match(L.buyerRefundBlock({ order: { ...order, payment_method: "legacy_wise" }, j: { queue_status: "running" }, slots: { services: [] } }), /non-refundable/);
  assert.match(L.buyerRefundBlock({ order, j: { queue_status: "running", complaint: "refund_rejected" }, slots: { services: [] } }), /already requested/);
  assert.equal(L.maskContact("081234567890"), "+62*****890");
  assert.equal(L.maskContact("@budi_ig"), "@bud****ig");
  assert.equal(L.maskContact("cici@example.com"), "@cic****om");
  assert.equal(L.maskContact("123"), "123");
  assert.equal(L.normalizeContact("+0062812"), "0062812".replace(/^0+/, ""));
  assert.equal(L.validateBundleRule({ rule_id: "xx", trigger_service: "A", trigger_qty: 1, gifts: [] }).message, "At least 1 gift required");
  assert.equal(L.validateBundleRule({ rule_id: "ok_1", trigger_service: "A", trigger_qty: 2, gifts: '[{"name":"B","qty":1}]', start_date: "2026-01-02", end_date: "2026-01-01" }).message, "End date must be after start");
  assert.equal(L.validateBundleRule({ rule_id: "ok_1", trigger_service: "A", trigger_qty: 2, gifts: [{ name: "B", qty: 1 }] }).rule_id, "OK_1");
  assert.equal(L.monthPaymentDate("2026-11").toISOString(), "2026-11-30T11:00:00.000Z"); // 18:00 WIB hari terakhir
  assert.equal(L.monthPaymentNote("2026-11"), "Payment for November 2026");
});

test("notif worker: kontak dimask, tanpa kredensial / harga jual, link /worker/joki", () => {
  const m = N.buildAssignMessage({ order: { order_code: "SKY-1", total_idr: 999999 }, j: { customer_name: "Ana", contact: "081234567890", product_label: "In Rush 1 Day CR Grey 2x", login_method: "login", login_platform: "Steam", inrush: true, rush_bonus_idr: 10000, worker_cost_snap: 22000, promo_gifts: [{ name: "1 Day CR Grey", qty: 1 }], customer_note: "[Sched:after] tolong cepat" }, now: T0 });
  assert.match(m, /\+62\*\*\*\*\*890/);
  assert.doesNotMatch(m, /081234567890|999999|999\.999/);
  assert.match(m, /IN RUSH/);
  assert.match(m, /Base Rp 12\.000 \+ Rush Rp 10\.000/);
  assert.match(m, /BONUS SERVICE/);
  assert.match(m, /🔗 Panel: https:\/\/skyra\.id\/worker\/joki/);
  assert.match(N.buildAssignMessage({ order: { order_code: "X" }, j: { login_method: "gandeng", product_label: "Eden Run" }, kind: "split", split: { remaining: 4, total: 7 } }), /SPLIT ORDER[\s\S]*Sisa — <b>4\/7 slot/);
});

test("sheet JOKI WEB: kolom = tab JOKI lama, QRIS >100rb −0,7%, batal/refund = 0, order lama dilewati", () => {
  const o = { order_code: "SKY-1", paid_at: "2026-12-15T02:00:00Z", total_idr: 245000, payment_method: "qris_gopay", status: "done" };
  const j = { product_label: "1 Month CR Grey", customer_name: "Fann", worker_id: "w", worker_cost_snap: 210000, queue_status: "done" };
  const r = SHEET.jokiSheetRow(o, j, "Elia");
  assert.deepEqual([r.tanggal, r.kode, r.nama, r.produk, r.worker, r.bayar, r.harga, r.diterima, r.modal, r.laba], ["2026-12-15", "SKY-1", "Fann", "1 Month CR Grey", "Elia", "QRIS", 245000, 243285, 210000, 33285]);
  assert.equal(SHEET.jokiSheetRow({ ...o, total_idr: 100000 }, j).diterima, 100000);
  assert.deepEqual(SHEET.jokiSheetRow({ ...o, status: "refunded", refunded_at: "x" }, { ...j, complaint: "refund" }).laba, 0);
  assert.equal(SHEET.jokiSheetRow(o, { ...j, worker_id: null }).modal, null);
  assert.equal(SHEET.jokiSheetRow(o, { ...j, legacy_record_id: "JK-1" }), null);
  assert.equal(SHEET.jokiSheetRow({ ...o, paid_at: null }, j), null);
});

test("cron: mati tanpa flag; bayangan hanya sinkron; live lengkap", () => {
  assert.equal(CRON.cronPlan({}).mode, "off");
  assert.deepEqual(CRON.cronPlan({ JOKI_ENABLED: "true", JOKI_SHADOW: "true" }).jobs.map((j) => j[1]), ["shadow-sync"]);
  const live = CRON.cronPlan({ JOKI_ENABLED: "true" }).jobs.map((j) => j[1]);
  for (const k of ["router", "expired", "purge-kredensial", "konsistensi", "backup", "payroll", "proof-gc", "notify-retry", "joki-web-sheet"]) assert.ok(live.includes(k), k);
  assert.equal(CRON.cronPlan({ JOKI_ENABLED: "true", JOKI_SHEET_SYNC: "false" }).jobs.some((j) => j[1] === "joki-web-sheet"), false);
});

test("guard bayangan & daftar aksi: tulis ditolak, baca/sinkron/whitelist boleh; tidak ada aksi admin bocor ke worker", () => {
  assert.equal(API.shadowRefusesAdmin("jsky_reassign", true), true);
  assert.equal(API.shadowRefusesAdmin("jsky_reveal_credentials", true), true);
  for (const a of ["jsky_payroll", "jsky_shadow_sync", "jsky_shadow_status", "jsky_whitelist_set", "jsky_order_detail"]) assert.equal(API.shadowRefusesAdmin(a, true), false, a);
  assert.equal(API.shadowRefusesAdmin("jsky_reassign", false), false);
  assert.deepEqual([...API.SHADOW_ADMIN_ALLOWED].sort(), [...A.JOKI_SHADOW_ADMIN_ALLOWED].sort());
  for (const a of API.SHADOW_ADMIN_ALLOWED) assert.ok(A.JOKI_ADMIN_ACTIONS[a], a);
  for (const a of ["proof_upload_url", "proof_commit", "proof_delete", "mark_done", "set_note", "set_status", "set_category_open", "reveal_credentials"]) {
    assert.equal(API.shadowRefusesWorker(a, A.JOKI_WORKER_READ_ACTIONS, true), true, a);
    assert.equal(A.JOKI_WORKER_READ_ACTIONS.has(a), false, a);
  }
  for (const a of A.JOKI_WORKER_READ_ACTIONS) assert.ok(A.JOKI_WORKER_ACTIONS[a], a);
  for (const k of Object.keys(A.JOKI_WORKER_ACTIONS)) assert.equal(k.startsWith("jsky_"), false);
  for (const k of Object.keys(A.JOKI_ADMIN_ACTIONS)) assert.ok(k.startsWith("jsky_"), k);
  assert.deepEqual(API.checkWorkerBody({ action: "me", actor: { user_id: "x" } }).status, 401);
  // log admin/worker tidak mencetak pesan reveal
  const src = fs.readFileSync(new URL("../src/joki/api.js", import.meta.url), "utf8");
  assert.match(src, /action === "jsky_reveal_credentials" \? ""/);
  assert.match(src, /action === "reveal_credentials" \? ""/);
});

test("handleJokiAdmin: 503 tanpa JOKI_ENABLED, 403 aksi tulis saat bayangan", async () => {
  const saved = { e: process.env.JOKI_ENABLED, s: process.env.JOKI_SHADOW };
  const out = [];
  const respond = (_res, status, body) => out.push([status, body]);
  try {
    delete process.env.JOKI_ENABLED;
    await API.handleJokiAdmin("jsky_reassign", { params: {} }, {}, respond, null);
    process.env.JOKI_ENABLED = "true";
    process.env.JOKI_SHADOW = "true";
    await API.handleJokiAdmin("jsky_reassign", { params: {} }, {}, respond, null);
    await API.handleJokiAdmin("jsky_tidak_ada", { params: {} }, {}, respond, null);
    await API.handleJokiAdmin("jsky_payroll", { params: { worker_id: "bukan-uuid" } }, {}, respond, null);
  } finally {
    process.env.JOKI_ENABLED = saved.e ?? "";
    process.env.JOKI_SHADOW = saved.s ?? "";
  }
  assert.deepEqual(out.map((x) => x[0]), [503, 403, 400, 400]);
  assert.equal(out[1][1].shadow, true);
});

test("redaksi bayangan: kredensial order Running diambil, kolom Credentials dikosongkan, Settings tidak aman dibuang", () => {
  const s = snapshot();
  s.JOKI_ORDERS[2][7] = "Steam||budi@x.com|||RahasiaSekali9"; // B Running
  s.JOKI_ORDERS[1][7] = "Google||ana@x.com|||lamaSekali"; // A Completed (export seharusnya sudah kosong)
  const { snap, creds } = SH.redactSnapshot(s);
  assert.deepEqual(creds, [{ record: "JK-BBB-021026-0002", cred: { platform: "Steam", login: "budi@x.com", password: "RahasiaSekali9" } }]);
  const txt = JSON.stringify(snap);
  assert.doesNotMatch(txt, /RahasiaSekali9|lamaSekali|budi@x\.com|ana@x\.com/);
  assert.match(snap.JOKI_ORDERS[4][7], /ABCD-EFGH-IJKL/); // friend code Via Gandeng tetap
  assert.equal(SH.safeSettingKey("Worker Bayu PIN"), false);
  assert.equal(SH.safeSettingKey("Telegram Bot Token"), false);
  assert.equal(SH.safeSettingKey("WA Group Bayu URL"), true);
  assert.equal(SH.safeSettingKey("Announcement EN"), true);
  const x = SH.settingsFromSafe({ "Store Open": "FALSE", "Sky Reset Hour": "15", "Joki Rate Mode": "percentage", "Joki Worker Pct": "75", "WA Group Bayu URL": "https://chat.whatsapp.com/x", Blacklist: "+62811, 0812 ,", "Auto Cancel Unpaid Hours": "24" });
  assert.deepEqual(x.settings, { store_open: "false", reset_hour_wib: "15", auto_cancel_hours: "24", rate_mode: "percentage", worker_pct: "75" });
  assert.deepEqual(x.wa, { Bayu: "https://chat.whatsapp.com/x" });
  assert.deepEqual(x.blacklist, ["62811", "812"]);
});

test("joki_export memakai JOKI_EXPORT_KEY khusus (bukan SECRET umum)", async () => {
  let sentBody = null;
  const fetchImpl = async (_u, o) => {
    sentBody = JSON.parse(o.body);
    return { json: async () => ({ ok: true, tabs: snapshot(), settings: { "Worker Bayu PIN": "1", "Store Open": "TRUE" } }) };
  };
  await assert.rejects(SH.fetchJokiSnapshot({ fetchImpl, env: { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "umum" } }), /JOKI_EXPORT_KEY/);
  await assert.rejects(SH.fetchJokiSnapshot({ fetchImpl, env: { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "sama", JOKI_EXPORT_KEY: "sama" } }), /tidak boleh sama/);
  const snap = await SH.fetchJokiSnapshot({ fetchImpl, env: { APPS_SCRIPT_URL: "https://x", APPS_SCRIPT_SECRET: "umum", JOKI_EXPORT_KEY: "khusus-ekspor" } });
  assert.equal(sentBody.export_key, "khusus-ekspor");
  assert.equal("key" in sentBody, false); // SECRET umum tidak pernah dikirim ke joki_export
  assert.deepEqual(snap.Settings_safe, { "Store Open": "TRUE" });
});

// ═══ Integrasi DB (PGlite) ══════════════════════════════════
async function freshDb() {
  const S = await import("../scripts/joki-migrate.mjs");
  const db = await S.pgliteDb(DIR);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121504_jsky_tahap_b.sql"), "utf8"));
  // Tahap C (role log admin_edit, checkout atomik, verifikasi pembeli) — wajib ada di cabang yang sama.
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121505_jsky_tahap_c.sql"), "utf8"));
  // Tahap 2 (refund/bukti atomik, GC yatim).
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121506_jsky_tahap2.sql"), "utf8"));
  // Parity 16/12 (batas hari berjalan, jsky_link_orders).
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121601_jsky_parity.sql"), "utf8"));
  await db.exec(`alter table auth.users add column email_confirmed_at timestamptz, add column raw_app_meta_data jsonb;
    create table public.heart_workers (id uuid primary key default gen_random_uuid(), user_id uuid, name text);
    create table public.heart_worker_whitelist (email text primary key, worker_id uuid);
    create table public.vouchers (code text primary key, used_count int);`);
  return { S, db };
}
const uid = () => crypto.randomUUID();
let seq = 0;
async function addUser(db, email, role = null) {
  const id = uid();
  await db.query(`insert into auth.users (id, email, email_confirmed_at, raw_app_meta_data) values ($1,$2,now(),'{"provider":"google"}')`, [id, email]);
  if (role) await db.query(`insert into public.user_roles (user_id, role) values ($1,$2)`, [id, role]);
  return id;
}
async function addWorker(db, name, o = {}) {
  const user = o.user === false ? null : await addUser(db, `${name.toLowerCase()}@w.test`, "worker");
  const r = await db.query(`insert into public.jsky_workers (name, user_id, status, work_status, open_cr, open_other, open_inrush, tg_chat_id, sort_order, wa_group_url)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`, [name, user, o.status || "active", o.work_status || "running", o.open_cr ?? true, o.open_other ?? true, o.open_inrush ?? false, o.tg ?? `-100${name.length}`, o.sort ?? ++seq * 10, o.wa || null]);
  return r.rows[0];
}
async function addOrder(db, { services, status = "paid", method = "qris_gopay", contact = "081200000001", login = "login", preferred = null, reorder = null, userId = null, now = T0 }) {
  const { rows: cat } = await db.query(`select name, category, price_idr::int price_idr, usd_price::float8 usd_price, amount from public.products where supplier='joki-sky'`);
  const d = L.buildOrderDraft({ services, catalog: cat, promoRules: L.activeRules(PROMO_ROWS, now), now });
  assert.equal(d.ok, true, d.error);
  const id = uid();
  const paid = ["paid", "fulfilling", "done"].includes(status);
  await db.query(`insert into public.orders (id, order_code, game_slug, game_name, product_name, product_price_idr, subtotal_idr, total_idr, supplier, phone, status, paid_at, payment_method, user_id, created_at)
    values ($1,$2,'joki-sky','Joki Sky',$3,$4,$4,$4,'joki-sky',$5,$6::text::public.order_status,$7,$8,$9,$10)`, [id, `SKY-${String(++seq).padStart(6, "0")}`, d.product_label, d.total_idr, contact, status, paid ? now.toISOString() : null, method, userId, now.toISOString()]);
  await db.query(`insert into public.jsky_orders (order_id, items, product_label, login_method, login_platform, friend_code, schedule, customer_name, contact, inrush, rush_count, rush_bonus_idr, promo_gifts, queue_status, preferred_worker_id, reorder_of, created_at)
    values ($1,$2::jsonb,$3,$4,$5,$6,'after','Ana',$7,$8,$9,$10,$11::jsonb,'waiting',$12,$13,$14)`, [id, JSON.stringify(d.items), d.product_label, login, login === "login" ? "Steam" : null, login === "gandeng" ? "ABCD-EFGH" : null, contact, d.inrush, d.rush_count, d.rush_bonus_idr, JSON.stringify(d.promo_gifts), preferred, reorder, now.toISOString()]);
  if (login === "login") await db.query(`insert into public.jsky_credentials (order_id, ciphertext) values ($1,$2)`, [id, C.encryptCred({ platform: "Steam", login: "buyer@x.com", password: "PwBuyer#1", oid: id }, KEYS.publicKeyB64)]);
  return { id, draft: d };
}
function fakes(db, client) {
  const ctl = { throwNext: false, failNext: false };
  const sent = [];
  const alerts = [];
  const notify = {
    ...N,
    sendJoki: async (chat, html) => {
      sent.push({ chat, html });
      return { ok: true, messageId: sent.length };
    },
    deleteJokiMessage: async (chat, id) => sent.push({ chat, deleted: id }),
    notifyJokiOwner: async (html) => {
      alerts.push(html);
      return { ok: true };
    },
  };
  const orderActions = {
    ORDER_ACTIONS: {
      confirm_paid: async (id) => {
        const r = await db.query(`update public.orders set status='paid', paid_at=now() where id=$1 and status in ('pending_payment','expired') returning id`, [id]);
        return { ok: r.rows.length === 1 };
      },
      cancel_pending: async (id) => {
        const r = await db.query(`update public.orders set status='cancelled' where id=$1 and status='pending_payment' returning id`, [id]);
        return { ok: r.rows.length === 1, message: "Tidak bisa dibatalkan" };
      },
    },
    // Sama dengan refundGuard umum: hanya done/failed, Wise ditolak; PayPal manual → refund_usd.
    refundDoCore: async (id, mode) => {
      if (ctl.throwNext) {
        ctl.throwNext = false;
        throw new Error("koneksi putus");
      }
      if (ctl.failNext) {
        ctl.failNext = false;
        return { ok: false, message: "Refund gagal: RPC error" };
      }
      const { rows } = await db.query(`select status::text, payment_method, payment_meta from public.orders where id=$1`, [id]);
      if (rows[0].payment_method === "wise") return { ok: false, message: "Order Wise tidak bisa di-refund" };
      if (!["done", "failed"].includes(rows[0].status)) return { ok: false, message: `Status ${rows[0].status}, refund hanya untuk DONE/gagal` };
      await db.query(`update public.orders set status='refunded', refunded_at=now(), refund_mode=$2 where id=$1`, [id, mode]);
      const usd = rows[0].payment_method === "paypal" && mode === "manual" ? Number(rows[0].payment_meta?.usd_base) : null;
      return { ok: true, data: { net_idr: 1, refund_usd: usd } };
    },
  };
  return { sent, alerts, notify, orderActions, ctl };
}
async function setupAll() {
  const { S, db } = await freshDb();
  const storage = memStorage();
  const client = pgSupabase(db, { storage });
  const f = fakes(db, client);
  let now = T0.getTime();
  A._setDeps({ db: client, storage, now: () => now, notify: f.notify, env: ENV, orderActions: f.orderActions });
  A._resetUploadLimit();
  CUR = { db, now: () => now };
  return { S, db, client, storage, ...f, setNow: (d) => (now = new Date(d).getTime()) };
}
// jsky_assign memakai now() DB (jam asli) — samakan assigned_at dengan jam palsu tes supaya
// batas hari berjalan (elapsedSkyDays) dihitung dari waktu tes.
let CUR = null;
async function clampAssigned() {
  if (CUR) await CUR.db.query(`update public.jsky_orders set assigned_at = $1 where assigned_at > $1`, [new Date(CUR.now()).toISOString()]);
}
async function route() {
  let r;
  while ((r = await A.runRouter()).data?.skipped) await new Promise((res) => setTimeout(res, 20));
  await clampAssigned();
  return r;
}
const actorOf = (w) => ({ user_id: w.user_id, label: `worker:${w.name}` });
const adminActor = { user_id: null, label: "owner" };
const q1 = async (db, sql, p = []) => (await db.query(sql, p)).rows[0];

test("router DB: round-robin + snapshot upah, In Rush strict → antrean waiting + peringatan sekali, reorder, refund_request ditahan", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia", { open_inrush: false });
  await addWorker(t.db, "Arta", { work_status: "holiday" });
  const o1 = await addOrder(t.db, { services: [{ name: "1 Week CR Grey" }] });
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  const rush = await addOrder(t.db, { services: [{ name: "In Rush 1 Day CR Grey", qty: 2 }] });
  const unpaid = await addOrder(t.db, { services: [{ name: "Eden Run" }], status: "pending_payment" });
  let r = await route();
  assert.equal(r.data.assigned, 2);
  const j1 = await q1(t.db, `select worker_id, queue_status, worker_cost_snap::int snap, rates_version from public.jsky_orders where order_id=$1`, [o1.id]);
  const j2 = await q1(t.db, `select worker_id, worker_cost_snap::int snap from public.jsky_orders where order_id=$1`, [o2.id]);
  assert.deepEqual([j1.worker_id, j1.queue_status, j1.snap, j1.rates_version], [bayu.id, "running", 35000, "2026-12-15 09:00:00"]);
  assert.deepEqual([j2.worker_id, j2.snap], [elia.id, 6000]); // round-robin, Eden 3000×2
  assert.equal((await q1(t.db, `select status::text s from public.orders where id=$1`, [o1.id])).s, "fulfilling");
  assert.equal((await q1(t.db, `select queue_status q, worker_id from public.jsky_orders where order_id=$1`, [rush.id])).q, "waiting");
  assert.equal((await q1(t.db, `select queue_status q from public.jsky_orders where order_id=$1`, [unpaid.id])).q, "waiting");
  assert.equal(t.alerts.length, 1);
  assert.match(t.alerts[0], /In Rush/);
  assert.equal(t.sent.filter((s) => s.html).length, 2);
  assert.match(t.sent[0].html, /NEW ORDER/);
  assert.doesNotMatch(t.sent.map((s) => s.html).join(), /PwBuyer|buyer@x\.com/);
  // peringatan tidak diulang
  await route();
  assert.equal(t.alerts.length, 1);
  // Elia buka In Rush → order rush masuk ke Elia (strict), upah = tarif In Rush (11000×2)
  const res = await A.JOKI_WORKER_ACTIONS.set_category_open(elia, { category: "inrush", open: true }, actorOf(elia));
  assert.equal(res.ok, true);
  await route(); // router juga dipicu buka kategori
  const jr = await q1(t.db, `select worker_id, worker_cost_snap::int snap, rush_bonus_idr from public.jsky_orders where order_id=$1`, [rush.id]);
  assert.deepEqual([jr.worker_id, jr.snap, jr.rush_bonus_idr], [elia.id, 22000, 10000]);
  // reorder → worker lama; refund_request → ditahan
  const re = await addOrder(t.db, { services: [{ name: "Eden Run" }], reorder: o1.id });
  const held = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.jsky_orders set complaint='refund_request' where order_id=$1`, [held.id]);
  await route();
  assert.equal((await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [re.id])).worker_id, bayu.id);
  assert.equal((await q1(t.db, `select queue_status from public.jsky_orders where order_id=$1`, [held.id])).queue_status, "waiting");
  assert.match(t.sent.filter((s) => s.html).at(-1).html, /REORDER/);
  // percentage mode
  await A.JOKI_ADMIN_ACTIONS.jsky_rate_config_set({ mode: "percentage", pct: 70 }, adminActor);
  const pct = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await route();
  assert.equal((await q1(t.db, `select worker_cost_snap::int snap from public.jsky_orders where order_id=$1`, [pct.id])).snap, 7000);
});

test("slot foto: signed upload → commit, dobel ditolak, bukan milik → 404, bonus, auto-complete, hapus sebelum reset", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const o = await addOrder(t.db, { services: [{ name: "1 Week CR Grey", qty: 2 }] }); // promo: +1 Day CR Grey bonus
  await route();
  const W_ = A.JOKI_WORKER_ACTIONS;
  // milik Bayu; Elia tidak bisa melihat / mengunggah
  assert.equal((await W_.order_detail(elia, { order_id: o.id })).status, 404);
  assert.equal((await W_.proof_upload_url(elia, { order_id: o.id, service: "CR", day: 1 }, actorOf(elia))).status, 404);
  const up = async (svc, day, bonus = false) => {
    const u = await W_.proof_upload_url(bayu, { order_id: o.id, service: svc, day, is_bonus: bonus }, actorOf(bayu));
    assert.equal(u.ok, true, u.message);
    assert.match(u.data.path, new RegExp(`^${o.id}/${bonus ? "bonus-" : ""}`));
    t.storage.from("joki-proof")._put(u.data.path);
    return W_.proof_commit(bayu, { order_id: o.id, service: svc, day, is_bonus: bonus, path: u.data.path }, actorOf(bayu));
  };
  // commit tanpa file → ditolak
  const u0 = await W_.proof_upload_url(bayu, { order_id: o.id, service: "CR", day: 1 }, actorOf(bayu));
  assert.match((await W_.proof_commit(bayu, { order_id: o.id, service: "CR", day: 1, path: u0.data.path }, actorOf(bayu))).message, /belum terunggah/);
  // path untuk slot lain → ditolak
  t.storage.from("joki-proof")._put(u0.data.path);
  assert.match((await W_.proof_commit(bayu, { order_id: o.id, service: "CR", day: 2, path: u0.data.path }, actorOf(bayu))).message, /Path foto tidak valid/);
  assert.equal((await up("CR", 1)).ok, true);
  assert.match((await W_.proof_upload_url(bayu, { order_id: o.id, service: "CR", day: 1 }, actorOf(bayu))).message, /sudah ada/);
  assert.match((await W_.proof_upload_url(bayu, { order_id: o.id, service: "CR", day: 15 }, actorOf(bayu))).message, /melebihi/);
  // mark_done sebelum penuh → ditolak
  assert.match((await W_.mark_done(bayu, { order_id: o.id }, actorOf(bayu))).message, /1\/15 slot/);
  // maks 1 slot per layanan per hari Sky → tiap Day diunggah di hari Sky berikutnya
  for (let d = 2; d <= 14; d++) {
    t.setNow(T0.getTime() + (d - 1) * 864e5);
    assert.equal((await up("CR", d)).data.completed, false);
  }
  // bonus belum → belum selesai; bonus terisi → auto-complete
  const last = await up("1 Day CR Grey", 1, true);
  assert.equal(last.data.completed, true);
  const st = await q1(t.db, `select j.queue_status q, o.status::text s, c.purge_after from public.jsky_orders j join public.orders o on o.id=j.order_id join public.jsky_credentials c on c.order_id=j.order_id where j.order_id=$1`, [o.id]);
  assert.deepEqual([st.q, st.s], ["done", "done"]);
  assert.ok(st.purge_after);
  t.setNow(T0);
  // hapus setelah selesai → ditolak
  const pid = (await q1(t.db, `select id from public.jsky_proofs where order_id=$1 and day=1 and not is_bonus`, [o.id])).id;
  assert.match((await W_.proof_delete(bayu, { proof_id: pid }, actorOf(bayu))).message, /sudah selesai/);
  // detail: foto bertanda tangan
  const det = await W_.order_detail(bayu, { order_id: o.id });
  assert.equal(det.data.proofs.length, 15);
  assert.match(det.data.proofs[0].url, /^https:\/\/storage\.test\/sign\/joki-proof\//);
  assert.equal(det.data.order.slots.complete, true);
  assert.equal("total_idr" in det.data.order, false);

  // hapus sebelum reset (order berjalan baru)
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }, { name: "Shard Run" }] });
  await route();
  const holder = (await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [o2.id])).worker_id === bayu.id ? bayu : elia;
  const other = holder === bayu ? elia : bayu;
  const u = await W_.proof_upload_url(holder, { order_id: o2.id, service: "Eden Run", day: 1 }, actorOf(holder));
  t.storage.from("joki-proof")._put(u.data.path);
  const c = await W_.proof_commit(holder, { order_id: o2.id, service: "Eden Run", day: 1, path: u.data.path }, actorOf(holder));
  assert.equal((await W_.proof_delete(other, { proof_id: c.data.proof_id }, actorOf(other))).status, 403);
  t.setNow("2026-12-15T08:00:00Z"); // 15:00 WIB → sudah lewat reset 14:00
  assert.match((await W_.proof_delete(holder, { proof_id: c.data.proof_id }, actorOf(holder))).message, /lewat reset/);
  t.setNow(T0);
  assert.equal((await W_.proof_delete(holder, { proof_id: c.data.proof_id }, actorOf(holder))).ok, true);
  assert.equal(t.storage.from("joki-proof")._has(u.data.path), false);
  // slot bisa diisi ulang setelah dihapus
  const u2 = await W_.proof_upload_url(holder, { order_id: o2.id, service: "Eden Run", day: 1 }, actorOf(holder));
  assert.equal(u2.ok, true);
  // worker resigning tidak bisa beraksi
  await t.db.query(`update public.jsky_workers set status='resigning' where id=$1`, [holder.id]);
  const resolved = await A.resolveWorker(holder.user_id);
  assert.match(resolved.error.message, /resigning/);
  assert.equal((await A.resolveWorker(holder.user_id, { readOnly: true })).worker.id, holder.id);
});

test("kredensial DB: hanya worker efektif + order running, setiap buka tercatat, owner tercatat, purge 7 hari", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await route();
  const W_ = A.JOKI_WORKER_ACTIONS;
  assert.equal((await W_.reveal_credentials(elia, { order_id: o.id }, actorOf(elia))).status, 404);
  const r = await W_.reveal_credentials(bayu, { order_id: o.id }, actorOf(bayu));
  assert.deepEqual(r.data, { platform: "Steam", login: "buyer@x.com", password: "PwBuyer#1" });
  // role 'owner' hanya bila email ∈ OWNER_EMAILS (dicek ulang dari Auth), selain itu 'admin'
  A._setDeps({ isOwner: async () => true });
  const a = await A.JOKI_ADMIN_ACTIONS.jsky_reveal_credentials({ order_id: o.id }, { user_id: bayu.user_id, label: "seinaaru@gmail.com" });
  assert.equal(a.ok, true);
  A._setDeps({ isOwner: async () => false });
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_reveal_credentials({ order_id: o.id }, { user_id: elia.user_id, label: "seinaaru@gmail.com" })).ok, true);
  A._setDeps({ isOwner: null });
  const log = (await t.db.query(`select role, user_id from public.jsky_credential_access where order_id=$1 order by id`, [o.id])).rows;
  assert.deepEqual(log.map((x) => x.role), ["worker", "owner", "admin"]);
  // edit kredensial: dekripsi lama tercatat 'owner_edit' (owner) / 'admin_edit' (admin lain),
  // hasil terenkripsi ulang terikat order
  A._setDeps({ isOwner: async () => true });
  const ed = await A.JOKI_ADMIN_ACTIONS.jsky_edit({ order_id: o.id, cred_password: "PwBaru#2" }, adminActor);
  assert.equal(ed.ok, true, ed.message);
  assert.equal((await q1(t.db, `select role from public.jsky_credential_access where order_id=$1 order by id desc limit 1`, [o.id])).role, "owner_edit");
  A._setDeps({ isOwner: async () => false });
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_edit({ order_id: o.id, cred_login: "buyer@x.com" }, adminActor)).ok, true);
  assert.equal((await q1(t.db, `select role from public.jsky_credential_access where order_id=$1 order by id desc limit 1`, [o.id])).role, "admin_edit");
  A._setDeps({ isOwner: null });
  assert.deepEqual((await W_.reveal_credentials(bayu, { order_id: o.id }, actorOf(bayu))).data, { platform: "Steam", login: "buyer@x.com", password: "PwBaru#2" });
  // tidak ada teks biasa di audit
  const audit = JSON.stringify((await t.db.query(`select before, after from public.admin_audit_log`)).rows);
  assert.doesNotMatch(audit, /PwBuyer|buyer@x\.com/);
  // kunci belum dipasang → tidak dibuka, tapi tidak bocor
  A._setDeps({ env: { JOKI_ENABLED: "true" } });
  assert.equal((await W_.reveal_credentials(bayu, { order_id: o.id }, actorOf(bayu))).status, 503);
  A._setDeps({ env: ENV });
  // selesai → +7 hari → purge
  await t.db.query(`update public.jsky_orders set queue_status='done', completed_at=now() - interval '8 days' where order_id=$1`, [o.id]);
  assert.equal((await W_.reveal_credentials(bayu, { order_id: o.id }, actorOf(bayu))).status, 403);
  const p = await A.purgeCredentials();
  assert.deepEqual([p.data.scheduled, p.data.purged], [1, 1]);
  const c = await q1(t.db, `select ciphertext, purged_at from public.jsky_credentials where order_id=$1`, [o.id]);
  assert.equal(c.ciphertext, null);
  assert.ok(c.purged_at);
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_reveal_credentials({ order_id: o.id }, adminActor)).message, /dihapus otomatis/);
  // order selesai baru (< 7 hari) → dijadwalkan, belum dihapus
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.jsky_orders set queue_status='done', completed_at=now() where order_id=$1`, [o2.id]);
  const p2 = await A.purgeCredentials();
  assert.deepEqual([p2.data.scheduled, p2.data.purged], [1, 0]);
  // order lama (migrasi) yang selesai setelah cutover: tetap +7 hari dari selesai, bukan langsung
  const o3 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.jsky_orders set legacy_record_id='JK-LAMA-1', queue_status='done', completed_at=now() - interval '2 days' where order_id=$1`, [o3.id]);
  const p3 = await A.purgeCredentials();
  assert.deepEqual([p3.data.scheduled, p3.data.purged], [1, 0]);
  const c3 = await q1(t.db, `select ciphertext, purge_after from public.jsky_credentials where order_id=$1`, [o3.id]);
  assert.ok(c3.ciphertext);
  assert.ok(new Date(c3.purge_after) > new Date(Date.now() + 4 * 864e5));
});

test("reassign / split + payroll proporsional slot (logic.js = getPayrollMonthlyJoki lama)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const arta = await addWorker(t.db, "Arta", { open_cr: false });
  const o = await addOrder(t.db, { services: [{ name: "1 Week CR Grey" }] });
  await t.db.query(`update public.jsky_workers set open_cr=false where id=$1`, [elia.id]);
  await route(); // Bayu
  await t.db.query(`update public.jsky_workers set open_cr=true where id=$1`, [elia.id]);
  const up = async (w, day) => {
    await clampAssigned();
    const u = await A.JOKI_WORKER_ACTIONS.proof_upload_url(w, { order_id: o.id, service: "CR", day }, actorOf(w));
    t.storage.from("joki-proof")._put(u.data.path);
    return A.JOKI_WORKER_ACTIONS.proof_commit(w, { order_id: o.id, service: "CR", day, path: u.data.path }, actorOf(w));
  };
  await up(bayu, 1);
  t.setNow(T0.getTime() + 864e5);
  await up(bayu, 2);
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_reassign({ order_id: o.id, worker_id: arta.id }, adminActor)).message, /tidak membuka/);
  const r = await A.JOKI_ADMIN_ACTIONS.jsky_reassign({ order_id: o.id, worker_id: elia.id }, adminActor);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual((await q1(t.db, `select ex_workers from public.jsky_orders where order_id=$1`, [o.id])).ex_workers, ["Bayu"]);
  for (let d = 3; d <= 7; d++) {
    t.setNow(T0.getTime() + (d - 1) * 864e5);
    await up(elia, d);
  }
  t.setNow(T0);
  // payroll: Bayu 2/7, Elia (current) 5/7 dari 35000
  const mk = "2026-12";
  const pb = (await A.computePayroll(bayu, { force: true })).find((m) => m.monthKey === mk);
  const pe = (await A.computePayroll(elia, { force: true })).find((m) => m.monthKey === mk);
  assert.equal(pb.delivery, 10000);
  assert.equal(pe.delivery, 25000);
  // split: order baru, Bayu 3/7 lalu split ke Elia → Deduction Bayu + Bonus Elia (4/7 × 35000 = 20000)
  const o2 = await addOrder(t.db, { services: [{ name: "1 Week CR Grey" }] });
  await t.db.query(`update public.jsky_orders set worker_id=$2, queue_status='running', worker_cost_snap=35000, assigned_at=$3 where order_id=$1`, [o2.id, bayu.id, T0.toISOString()]);
  for (let d = 1; d <= 3; d++) {
    t.setNow(T0.getTime() + (d - 1) * 864e5);
    const u = await A.JOKI_WORKER_ACTIONS.proof_upload_url(bayu, { order_id: o2.id, service: "CR", day: d }, actorOf(bayu));
    t.storage.from("joki-proof")._put(u.data.path);
    await A.JOKI_WORKER_ACTIONS.proof_commit(bayu, { order_id: o2.id, service: "CR", day: d, path: u.data.path }, actorOf(bayu));
  }
  t.setNow(T0.getTime() + 3 * 864e5);
  const s = await A.JOKI_ADMIN_ACTIONS.jsky_split({ order_id: o2.id, worker_id: elia.id }, adminActor);
  assert.equal(s.ok, true, s.message);
  assert.match(s.message, /4\/7 slot.*Rp 20\.000/);
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_split({ order_id: o2.id, worker_id: arta.id }, adminActor)).message, /tidak membuka|split/);
  const fin = (await t.db.query(`select w.name, f.kind, f.amount_idr::int a from public.jsky_finance f join public.jsky_workers w on w.id=f.worker_id order by f.id`)).rows;
  assert.deepEqual(fin.map((x) => [x.name, x.kind, x.a]), [["Bayu", "deduction", 20000], ["Elia", "bonus", 20000]]);
  // setelah split, worker efektif = Elia; Bayu tidak bisa unggah, Elia bisa
  await clampAssigned();
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_upload_url(bayu, { order_id: o2.id, service: "CR", day: 4 }, actorOf(bayu))).status, 404);
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_upload_url(elia, { order_id: o2.id, service: "CR", day: 4 }, actorOf(elia))).ok, true);
  // panel worker: nama worker lain disamarkan (owner 16/12, sama dengan Heart)
  const de = await A.JOKI_WORKER_ACTIONS.order_detail(elia, { order_id: o2.id }, actorOf(elia));
  assert.equal(de.ok, true, de.message);
  assert.doesNotMatch(JSON.stringify(de.data), /Bayu/);
  assert.equal(de.data.order.split_worker, "Elia");
  assert.equal(de.data.order.worker, "Worker lain");
  const qe = (await A.JOKI_WORKER_ACTIONS.my_queue(elia, {}, actorOf(elia))).data.orders.find((x) => x.order_id === o2.id);
  assert.doesNotMatch(JSON.stringify(qe), /Bayu/);
  const adm = await A.JOKI_ADMIN_ACTIONS.jsky_order_detail({ order_id: o2.id }, adminActor);
  assert.equal(adm.data.order.worker, "Bayu");
  // reassign order yang sudah split ditolak (upah lama dihitung dari Worker asli)
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_reassign({ order_id: o2.id, worker_id: arta.id }, adminActor)).message, /split/);
  // payroll split (port persis): Worker asli dapat penuh 35000, SplitTo 0 + bonus finance
  const pb2 = (await A.computePayroll(bayu, { force: true })).find((m) => m.monthKey === mk);
  const pe2 = (await A.computePayroll(elia, { force: true })).find((m) => m.monthKey === mk);
  assert.deepEqual([pb2.delivery, pb2.deduction, pb2.total], [45000, 20000, 25000]);
  assert.deepEqual([pe2.delivery, pe2.bonus, pe2.total], [25000, 20000, 45000]);
  // tandai lunas bulan: Payment = sisa, tanggal hari terakhir 18:00 WIB; klik kedua ditolak
  const mp = await A.JOKI_ADMIN_ACTIONS.jsky_mark_month_paid({ worker_id: bayu.id, month: mk }, adminActor);
  assert.equal(mp.ok, true, mp.message);
  assert.equal(mp.data.amount, 25000);
  const pay = await q1(t.db, `select happened_at, note from public.jsky_finance where kind='payment'`);
  assert.equal(new Date(pay.happened_at).toISOString(), "2026-12-31T11:00:00.000Z");
  assert.equal(pay.note, "Payment for December 2026");
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_mark_month_paid({ worker_id: bayu.id, month: mk }, adminActor)).message, /lunas/);
  assert.equal((await A.computePayroll(bayu, { force: true })).find((m) => m.monthKey === mk).isPaid, true);
});

test("payroll dari DB (loader VPS) = getPayrollMonthlyJoki lama atas snapshot", { skip }, async () => {
  const { S, db } = await freshDb();
  const plan = (await import("../src/joki/migrate.js")).buildMigration(snapshot(), { decisions: FIXTURE_DECISIONS });
  await S.stageAndCommit(S.pgliteExec(db), plan);
  const storage = memStorage();
  A._setDeps({ db: pgSupabase(db, { storage }), storage, env: ENV, now: () => T0.getTime() });
  const snap = snapshot();
  const others = LG.otherServiceNames(snap.PriceList);
  for (const name of ["Bayu", "Elia", "Arta", "Ciel"]) {
    const w = await q1(db, `select * from public.jsky_workers where name=$1`, [name]);
    const legacy = LG.getPayrollMonthlyJoki(name, snap, others);
    const mine = (await A.computePayroll(w, { force: true })).map(({ pendingRefundRequests, ...m }) => m);
    assert.deepEqual(mine, legacy, name);
  }
});

test("refund penuh / approve / reject / cancel + permintaan refund pembeli + rating", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }], userId: await addUser(t.db, "buyer@b.test") });
  await route();
  const B = A.JOKI_BUYER_ACTIONS;
  // pembeli tanpa verifikasi: tanpa nama worker / kontak / foto
  const v0 = await B.buyer_view({ order_id: o.id, verified: false });
  assert.equal(v0.data.verified, false);
  assert.equal(v0.data.worker.name, null);
  for (const k of ["contact", "timeline", "wa_group_url", "friend_code"]) assert.equal(k in v0.data, false, k);
  assert.equal((await B.buyer_refund_request({ order_id: o.id, verified: false, reason: "batal" })).status, 403);
  const v1 = await B.buyer_view({ order_id: o.id, verified: true });
  assert.equal(v1.data.worker.name, "Bayu");
  assert.equal(v1.data.can_request_refund, true);
  assert.deepEqual(v1.data.queue, { position: 1, total: 1, ahead: 0, scope: "worker" });
  // permintaan refund → admin approve (refund_do: order dibatalkan sebelum dikerjakan = gagal → refund)
  const rq = await B.buyer_refund_request({ order_id: o.id, verified: true, reason: "berubah pikiran", bank: "BCA", account: "123" });
  assert.equal(rq.ok, true, rq.message);
  assert.match(t.alerts.at(-1), /Permintaan refund/);
  assert.match((await B.buyer_refund_request({ order_id: o.id, verified: true, reason: "lagi" })).message, /already requested/);
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_refund_approve({ order_id: o.id }, adminActor)).status, 400); // mode wajib
  const ap = await A.JOKI_ADMIN_ACTIONS.jsky_refund_approve({ order_id: o.id, mode: "wallet" }, adminActor);
  assert.equal(ap.ok, true, ap.message);
  const s = await q1(t.db, `select j.queue_status q, j.complaint, o.status::text st, o.refunded_at from public.jsky_orders j join public.orders o on o.id=j.order_id where j.order_id=$1`, [o.id]);
  assert.deepEqual([s.q, s.complaint, s.st], ["cancelled", "refund", "refunded"]);
  assert.match(t.sent.filter((x) => x.html).at(-1).html, /dibatalkan admin/);
  // refund ditolak bila slot sudah diunggah; PayPal tidak bisa refund
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }, { name: "Shard Run" }] });
  await route();
  const u = await A.JOKI_WORKER_ACTIONS.proof_upload_url(bayu, { order_id: o2.id, service: "Eden Run", day: 1 }, actorOf(bayu));
  t.storage.from("joki-proof")._put(u.data.path);
  await A.JOKI_WORKER_ACTIONS.proof_commit(bayu, { order_id: o2.id, service: "Eden Run", day: 1, path: u.data.path }, actorOf(bayu));
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: o2.id, mode: "manual" }, adminActor)).message, /sudah mulai \(1 slot/);
  assert.match((await B.buyer_refund_request({ order_id: o2.id, verified: true, reason: "x y z" })).message, /already uploaded 1/);
  // Wise tidak bisa refund (admin & pembeli); PayPal bisa (owner 17/12/2026)
  const ws = await addOrder(t.db, { services: [{ name: "Eden Run" }], method: "wise" });
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: ws.id, mode: "manual" }, adminActor)).message, /Order Wise tidak bisa di-refund/);
  assert.match((await B.buyer_refund_request({ order_id: ws.id, verified: true, reason: "x y z" })).message, /Wise payments are non-refundable/);
  const pp = await addOrder(t.db, { services: [{ name: "Eden Run" }], method: "paypal" });
  // PayPal tanpa usd_base: manual ditolak SEBELUM antrean disentuh; wallet tamu ditolak seperti biasa
  const ppNo = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: pp.id, mode: "manual" }, adminActor);
  assert.equal(ppNo.ok, false);
  assert.match(ppNo.message, /tidak tercatat.*cek nominalnya manual/);
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: pp.id, mode: "wallet" }, adminActor)).message, /Order tamu/);
  assert.equal((await q1(t.db, `select queue_status q from public.jsky_orders where order_id=$1`, [pp.id])).q, "waiting");
  // usd_base > usd_total → ditolak (tidak boleh mengembalikan lebih dari yang dibayar)
  await t.db.query(`update public.orders set payment_meta='{"usd_base": 9, "usd_total": 8.5}'::jsonb where id=$1`, [pp.id]);
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: pp.id, mode: "manual" }, adminActor)).message, /tidak wajar/);
  await t.db.query(`update public.orders set payment_meta='{"usd_base": 8.5, "usd_total": 8.5}'::jsonb where id=$1`, [pp.id]);
  const ppOk = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: pp.id, mode: "manual" }, adminActor);
  assert.equal(ppOk.ok, true, ppOk.message);
  assert.match(ppOk.message, /kirim balik lewat PayPal: \$8\.50/);
  assert.deepEqual(await q1(t.db, `select j.queue_status q, o.status::text st from public.jsky_orders j join public.orders o on o.id=j.order_id where j.order_id=$1`, [pp.id]), { q: "cancelled", st: "refunded" });
  // pembeli PayPal boleh MEMINTA refund
  const pp2 = await addOrder(t.db, { services: [{ name: "Eden Run" }], method: "paypal", contact: "081200000077" });
  const ppReq = await B.buyer_refund_request({ order_id: pp2.id, verified: true, reason: "x y z" });
  assert.equal(ppReq.ok, true, ppReq.message);
  await A.JOKI_ADMIN_ACTIONS.jsky_refund_reject({ order_id: pp2.id, note: "tes" }, adminActor);
  // refund gagal (melempar / ditolak) → status order & antrean dikembalikan, peringatan, bisa dicoba ulang;
  // sukses → voucher dikembalikan (used_count −1, tidak minus)
  await t.db.query(`insert into public.vouchers (code, used_count) values ('HEMAT', 3)`);
  const vo = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.orders set voucher_code='HEMAT', voucher_discount_idr=500 where id=$1`, [vo.id]);
  await route();
  const before = await q1(t.db, `select o.status::text st, j.queue_status q, j.complaint from public.orders o join public.jsky_orders j on j.order_id=o.id where o.id=$1`, [vo.id]);
  t.ctl.throwNext = true;
  const f1 = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: vo.id, mode: "manual" }, adminActor);
  assert.equal(f1.ok, false);
  assert.match(f1.message, /koneksi putus — status dikembalikan/);
  assert.match(t.alerts.at(-1), /Refund Joki gagal/);
  assert.deepEqual(await q1(t.db, `select o.status::text st, j.queue_status q, j.complaint from public.orders o join public.jsky_orders j on j.order_id=o.id where o.id=$1`, [vo.id]), before);
  t.ctl.failNext = true;
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: vo.id, mode: "manual" }, adminActor)).message, /RPC error — status dikembalikan/);
  assert.deepEqual(await q1(t.db, `select o.status::text st, j.queue_status q, j.complaint from public.orders o join public.jsky_orders j on j.order_id=o.id where o.id=$1`, [vo.id]), before);
  assert.equal((await q1(t.db, `select used_count from public.vouchers where code='HEMAT'`)).used_count, 3);
  const f3 = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: vo.id, mode: "manual" }, adminActor);
  assert.equal(f3.ok, true, f3.message);
  assert.equal((await q1(t.db, `select used_count from public.vouchers where code='HEMAT'`)).used_count, 2);
  await t.db.query(`update public.vouchers set used_count=0`);
  assert.equal((await t.db.query(`select public.decrement_voucher_usage('HEMAT') r`)).rows[0].r, null); // tidak minus
  assert.equal((await q1(t.db, `select used_count from public.vouchers where code='HEMAT'`)).used_count, 0);
  // tolak permintaan → order lanjut
  await t.db.query(`update public.jsky_orders set complaint='refund_request', refund_meta='{"reason":"x"}' where order_id=$1`, [pp.id]);
  const rj = await A.JOKI_ADMIN_ACTIONS.jsky_refund_reject({ order_id: pp.id, note: "sudah jalan" }, adminActor);
  assert.equal(rj.ok, true);
  assert.equal((await q1(t.db, `select complaint from public.jsky_orders where order_id=$1`, [pp.id])).complaint, "refund_rejected");
  // cancel order belum bayar
  const un = await addOrder(t.db, { services: [{ name: "Eden Run" }], status: "pending_payment" });
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_cancel({ order_id: un.id }, adminActor)).ok, true);
  assert.equal((await q1(t.db, `select queue_status from public.jsky_orders where order_id=$1`, [un.id])).queue_status, "cancelled");
  // cancel order berjalan → diarahkan ke refund
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_cancel({ order_id: o2.id }, adminActor)).message, /sudah dikerjakan/);
  // rating: hanya done, sekali, kredensial di feedback diredaksi
  assert.match((await B.buyer_rate({ order_id: o2.id, verified: true, rating: 5 })).message, /Only completed/);
  await t.db.query(`update public.jsky_orders set queue_status='done' where order_id=$1`, [o2.id]);
  assert.equal((await B.buyer_rate({ order_id: o2.id, verified: true, rating: 9 })).status, 400);
  assert.equal((await B.buyer_rate({ order_id: o2.id, verified: true, rating: 5, feedback: "mantap, pw: rahasia123" })).ok, true);
  assert.match((await B.buyer_rate({ order_id: o2.id, verified: true, rating: 4 })).message, /Already rated/);
  assert.equal((await q1(t.db, `select feedback from public.jsky_orders where order_id=$1`, [o2.id])).feedback, "[kredensial dihapus]");
  // order bukan Joki → tidak ditemukan
  assert.equal((await B.buyer_view({ order_id: uid(), verified: true })).status, 404);
});

test("resign 3 langkah: start → preview/migrate (reassign & oper SplitTo) → finalize (payment akhir, role dicabut)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia", { open_inrush: true });
  const arta = await addWorker(t.db, "Arta");
  const a1 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  const a2 = await addOrder(t.db, { services: [{ name: "1 Day CR Grey" }] });
  await t.db.query(`update public.jsky_orders set worker_id=$1, queue_status='running', worker_cost_snap=3000 where order_id=$2`, [bayu.id, a1.id]);
  await t.db.query(`update public.jsky_orders set worker_id=$1, split_worker_id=$2, queue_status='running', worker_cost_snap=6000 where order_id=$3`, [arta.id, bayu.id, a2.id]);
  const ADM = A.JOKI_ADMIN_ACTIONS;
  assert.match((await ADM.jsky_resign_migrate({ worker_id: bayu.id }, adminActor)).message, /Resigning/);
  assert.equal((await ADM.jsky_resign_start({ worker_id: bayu.id }, adminActor)).ok, true);
  assert.match((await ADM.jsky_resign_start({ worker_id: bayu.id }, adminActor)).message, /sudah dalam proses/);
  assert.equal((await A.resolveWorker(bayu.user_id)).error.status, 403);
  const pv = await ADM.jsky_resign_preview({ worker_id: bayu.id });
  assert.deepEqual([pv.data.orders.other.length, pv.data.orders.cr.length, pv.data.orders.cr[0].as_split], [1, 1, true]);
  assert.equal(pv.data.can_proceed, true);
  assert.match((await ADM.jsky_resign_finalize({ worker_id: bayu.id }, adminActor)).message, /Masih ada 2 order aktif/);
  assert.equal((await ADM.jsky_resign_migrate({ worker_id: bayu.id, target_other: elia.id }, adminActor)).status, 400); // target CR belum dipilih
  const mg = await ADM.jsky_resign_migrate({ worker_id: bayu.id, target_other: elia.id, target_cr: elia.id }, adminActor);
  assert.equal(mg.ok, true, mg.message);
  assert.equal((await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [a1.id])).worker_id, elia.id);
  const a2r = await q1(t.db, `select worker_id, split_worker_id from public.jsky_orders where order_id=$1`, [a2.id]);
  assert.deepEqual([a2r.worker_id, a2r.split_worker_id], [arta.id, elia.id]);
  // oper SplitTo saat resign (port lama): Deduction Bayu + Bonus Elia sebesar sisa slot (1/1 × 6000)
  const fin = (await t.db.query(`select w.name, f.kind, f.amount_idr::int a, f.note from public.jsky_finance f join public.jsky_workers w on w.id=f.worker_id order by f.id`)).rows;
  assert.deepEqual(fin.map((x) => [x.name, x.kind, x.a]), [["Bayu", "deduction", 6000], ["Elia", "bonus", 6000]]);
  assert.match(fin[0].note, /^Resign split-out 1\/1 slot/);
  // saldo: bonus 10000 − potongan 6000 → payment akhir 4000 ("Final resign settlement")
  await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount: 10000, note: "bonus" }, adminActor);
  const fz = await ADM.jsky_resign_finalize({ worker_id: bayu.id }, adminActor);
  assert.equal(fz.ok, true, fz.message);
  assert.equal(fz.data.final_payment, 4000);
  assert.equal((await q1(t.db, `select note from public.jsky_finance where kind='payment'`)).note, "Final resign settlement");
  const w = await q1(t.db, `select status, user_id, open_cr from public.jsky_workers where id=$1`, [bayu.id]);
  assert.deepEqual([w.status, w.user_id, w.open_cr], ["resigned", null, false]);
  assert.equal((await t.db.query(`select 1 from public.user_roles where user_id=$1`, [bayu.user_id])).rows.length, 0);
  assert.match((await ADM.jsky_resign_finalize({ worker_id: bayu.id }, adminActor)).message, /Resigning/);
  // nama resign = blacklist nama
  assert.match((await ADM.jsky_worker_create({ name: "bayu" }, adminActor)).message, /di-blacklist/);
});

test("identitas worker: klaim whitelist Joki, satu akun = Heart ATAU Joki, whitelist bentrok Heart ditolak", { skip }, async () => {
  const t = await setupAll();
  const ADM = A.JOKI_ADMIN_ACTIONS;
  const c = await ADM.jsky_worker_create({ name: "Nova", email: "Nova@Gmail.com", open_inrush: true }, adminActor);
  assert.equal(c.ok, true, c.message);
  assert.match((await ADM.jsky_worker_create({ name: "Dua Kata" }, adminActor)).message, /1 kata/);
  const u = await addUser(t.db, "nova@gmail.com");
  const cl = (await t.db.query(`select public.jsky_claim_worker($1) r`, [u])).rows[0].r;
  assert.equal(cl.ok, true);
  assert.equal((await q1(t.db, `select role from public.user_roles where user_id=$1`, [u])).role, "worker");
  const w = await A.resolveWorker(u);
  assert.equal(w.worker.name, "Nova");
  // akun worker Heart tidak bisa klaim Joki
  const hu = await addUser(t.db, "hw@gmail.com", "worker");
  await t.db.query(`insert into public.heart_workers (user_id, name) values ($1,'HeartW')`, [hu]);
  await t.db.query(`insert into public.heart_worker_whitelist (email) values ('hw@gmail.com')`);
  const jw = await ADM.jsky_worker_create({ name: "Kedua" }, adminActor);
  assert.match((await ADM.jsky_whitelist_set({ worker_id: jw.data.worker_id, email: "hw@gmail.com" }, adminActor)).message, /worker Heart/);
  await t.db.query(`insert into public.jsky_worker_whitelist (email, worker_id) values ('hw@gmail.com',$1)`, [jw.data.worker_id]);
  assert.equal((await t.db.query(`select public.jsky_claim_worker($1) r`, [hu])).rows[0].r.code, "other_service");
  assert.match((await A.resolveWorker(hu)).error.message, /Joki tidak terdaftar/);
  // akun bukan Google terverifikasi
  const nv = uid();
  await t.db.query(`insert into auth.users (id, email) values ($1,'x@gmail.com')`, [nv]);
  assert.equal((await t.db.query(`select public.jsky_claim_worker($1) r`, [nv])).rows[0].r.code, "not_verified");
  // cabut whitelist: role worker dicabut (bukan worker Heart)
  const nova = await q1(t.db, `select id from public.jsky_workers where name='Nova'`);
  assert.equal((await ADM.jsky_whitelist_set({ worker_id: nova.id, email: "" }, adminActor)).ok, true);
  assert.equal((await t.db.query(`select 1 from public.user_roles where user_id=$1`, [u])).rows.length, 0);
});

test("admin lain: harga/tarif + audit, promo CRUD, blacklist, settings, finance edit/hapus, konsistensi, expired", { skip }, async () => {
  const t = await setupAll();
  const ADM = A.JOKI_ADMIN_ACTIONS;
  const prod = await q1(t.db, `select id from public.products where supplier='joki-sky' and name='Eden Run'`);
  assert.match((await ADM.jsky_price_set({ product_id: prod.id, price_idr: 2000 }, adminActor)).message, /Margin negatif/);
  assert.equal((await ADM.jsky_price_set({ product_id: prod.id, price_idr: 6000, is_available: true }, adminActor)).ok, true);
  assert.match((await ADM.jsky_rate_set({ service: "Eden Run", rate_idr: 7000 }, adminActor)).message, /tidak boleh melebihi/);
  assert.equal((await ADM.jsky_rate_set({ service: "Eden Run", rate_idr: 3500 }, adminActor)).ok, true);
  const aud = (await t.db.query(`select action, before, after from public.admin_audit_log where action in ('jsky_price_change','jsky_rate_change') order by created_at`)).rows;
  assert.deepEqual(aud.map((a) => a.action), ["jsky_price_change", "jsky_rate_change"]);
  assert.equal(aud[0].before.price_idr, 5000);
  assert.equal(aud[1].after.rate_idr, 3500);
  assert.equal((await ADM.jsky_price_add({ category: "Other Service", name: "Moon Run", price_idr: 8000, rate_idr: 5000 }, adminActor)).ok, true);
  assert.match((await ADM.jsky_price_add({ category: "other", name: "moon run", price_idr: 8000 }, adminActor)).message, /sudah ada/);
  // promo
  assert.equal((await ADM.jsky_promo_add({ rule_id: "eden5", trigger_service: "Eden Run", trigger_qty: 5, gifts: [{ name: "Shard Run", qty: 1 }], active: true }, adminActor)).ok, true);
  assert.match((await ADM.jsky_promo_add({ rule_id: "EDEN5", trigger_service: "Eden Run", trigger_qty: 5, gifts: [{ name: "Shard Run", qty: 1 }] }, adminActor)).message, /sudah ada/);
  assert.equal((await ADM.jsky_promo_toggle({ rule_id: "EDEN5" }, adminActor)).data.active, false);
  assert.equal((await ADM.jsky_promo_update({ rule_id: "EDEN5", trigger_qty: 3 }, adminActor)).ok, true);
  assert.equal((await q1(t.db, `select trigger_qty, active from public.jsky_promo_rules where rule_id='EDEN5'`)).trigger_qty, 3);
  assert.equal((await ADM.jsky_promo_delete({ rule_id: "EDEN5" }, adminActor)).ok, true);
  // blacklist (normalizeContact lama)
  const bl = await ADM.jsky_blacklist_add({ contact: "+0812345" }, adminActor);
  assert.equal(bl.ok, true);
  assert.equal(await A.isBlacklisted({ contact: "0812345" }), true);
  assert.match((await ADM.jsky_blacklist_add({ contact: "812345" }, adminActor)).message, /Sudah ada di blacklist/);
  assert.equal((await ADM.jsky_blacklist_remove({ id: bl.data.id }, adminActor)).ok, true);
  // settings: whitelist kunci, tanpa PIN/token
  assert.equal((await ADM.jsky_setting_set({ key: "reset_hour_wib", value: "15" }, adminActor)).ok, true);
  assert.equal((await ADM.jsky_setting_set({ key: "worker_pin", value: "1" }, adminActor)).status, 400);
  assert.equal((await ADM.jsky_setting_set({ key: "reset_hour_wib", value: "25" }, adminActor)).status, 400);
  // finance
  const bayu = await addWorker(t.db, "Bayu");
  const f = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "Deduction", amount: 5000, month: "2026-11" }, adminActor);
  assert.equal(f.ok, true);
  assert.equal(new Date((await q1(t.db, `select happened_at from public.jsky_finance where id=$1`, [f.data.id])).happened_at).toISOString(), "2026-11-01T05:00:00.000Z");
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "tips", amount: 1 }, adminActor)).status, 400);
  assert.equal((await ADM.jsky_finance_edit({ id: f.data.id, kind: "bonus", amount: 7000 }, adminActor)).ok, true);
  assert.equal((await ADM.jsky_payroll({ worker_id: bayu.id })).data.months[0].bonus, 7000);
  assert.equal((await ADM.jsky_finance_delete({ id: f.data.id }, adminActor)).ok, true);
  // konsistensi: running tanpa bayar → peringatan
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }], status: "pending_payment" });
  await t.db.query(`update public.jsky_orders set queue_status='running', worker_id=$2 where order_id=$1`, [o.id, bayu.id]);
  const cc = await ADM.jsky_check_consistency({}, adminActor);
  assert.ok(cc.data.issues.some((x) => x.issues.includes("UNPAID_RUNNING")));
  assert.match(t.alerts.at(-1), /konsistensi/);
  // order kedaluwarsa (expirer umum) → antrean Joki ditutup + kredensial dijadwalkan hapus
  const ex = await addOrder(t.db, { services: [{ name: "Eden Run" }], status: "pending_payment" });
  await t.db.query(`update public.orders set status='expired' where id=$1`, [ex.id]);
  assert.equal((await A.syncExpired()).data.closed, 1);
  const exr = await q1(t.db, `select j.queue_status, c.purge_after from public.jsky_orders j join public.jsky_credentials c on c.order_id=j.order_id where j.order_id=$1`, [ex.id]);
  assert.equal(exr.queue_status, "cancelled");
  assert.ok(exr.purge_after);
  // mark paid (PayPal/Wise manual) lewat confirm_paid lalu router
  const ppl = await addOrder(t.db, { services: [{ name: "Eden Run" }], status: "pending_payment", method: "paypal" });
  const mp = await ADM.jsky_mark_paid_order({ order_id: ppl.id }, adminActor);
  assert.equal(mp.ok, true, mp.message);
  assert.equal((await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [ppl.id])).worker_id, bayu.id);
});

test("mode bayangan: sinkron snapshot → kredensial Running terenkripsi (tanpa teks biasa), purge saat tidak Running, settings aman", { skip }, async () => {
  const { db } = await freshDb();
  const client = pgSupabase(db);
  const s = snapshot();
  s.JOKI_ORDERS[2][7] = "Steam||budi@x.com|||RahasiaSekali9"; // B Running
  s.Settings_safe = { "Sky Reset Hour": "15", "WA Group Elia URL": "https://chat.whatsapp.com/elia", Blacklist: "0811111", "Worker Bayu PIN": "999999" };
  const alerts = [];
  const r = await SH.runShadowSync({ label: "test", deps: { db: client, env: ENV, snapshot: s, decisions: FIXTURE_DECISIONS, recordAlert: async (m) => alerts.push(m) } });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.data.extra.cred_written, 1);
  const oid = (await import("../src/joki/migrate.js")).legacyUuid("JK-BBB-021026-0002");
  const c = await q1(db, `select ciphertext from public.jsky_credentials where order_id=$1`, [oid]);
  assert.deepEqual(C.decryptCred(c.ciphertext, { orderId: oid, env: ENV }), { platform: "Steam", login: "budi@x.com", password: "RahasiaSekali9" });
  const dump = JSON.stringify((await db.query(`select * from public.jsky_orders`)).rows) + JSON.stringify((await db.query(`select * from public.orders`)).rows) + JSON.stringify((await db.query(`select * from public.jsky_sync_state`)).rows) + JSON.stringify((await db.query(`select * from public.admin_audit_log`)).rows);
  assert.doesNotMatch(dump, /RahasiaSekali9|budi@x\.com/);
  assert.equal((await q1(db, `select value from public.jsky_settings where key='reset_hour_wib'`)).value, "15");
  assert.equal((await q1(db, `select wa_group_url from public.jsky_workers where name='Elia'`)).wa_group_url, "https://chat.whatsapp.com/elia");
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_blacklist where contact='811111'`)).n, 1);
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_settings where key ~* 'pin|token'`)).n, 0);
  // sinkron ulang tanpa perubahan → tidak menulis ulang kredensial
  const r2 = await SH.runShadowSync({ label: "test", deps: { db: client, env: ENV, snapshot: s, decisions: FIXTURE_DECISIONS } });
  assert.equal(r2.data.extra.cred_written, 0);
  // B selesai di sistem lama → kredensial dihapus
  s.JOKI_ORDERS[2][10] = "Completed";
  const r3 = await SH.runShadowSync({ label: "test", deps: { db: client, env: ENV, snapshot: s, decisions: FIXTURE_DECISIONS } });
  assert.equal(r3.ok, true, r3.message);
  assert.equal(r3.data.extra.cred_purged, 1);
  assert.equal((await q1(db, `select ciphertext from public.jsky_credentials where order_id=$1`, [oid])).ciphertext, null);
  // kunci belum dipasang → kredensial dilewati, tidak gagal
  s.JOKI_ORDERS[2][10] = "Running";
  const r4 = await SH.runShadowSync({ label: "test", deps: { db: client, env: { JOKI_ENABLED: "true" }, snapshot: s, decisions: FIXTURE_DECISIONS } });
  assert.equal(r4.data.extra.cred_skipped, 1);
  // gagal (snapshot rusak) → peringatan panel (throttle 6 jam)
  const bad = await SH.runShadowSync({ label: "test", deps: { db: client, env: ENV, snapshot: { JOKI_ORDERS: [["x"]] }, recordAlert: async (m) => alerts.push(m) } });
  assert.equal(bad.ok, false);
  await SH.runShadowSync({ label: "test", deps: { db: client, env: ENV, snapshot: { JOKI_ORDERS: [["x"]] }, recordAlert: async (m) => alerts.push(m) } });
  assert.equal(alerts.length, 1);
});

test("SQL 1504: hak akses fungsi service_role saja, tabel baru RLS tanpa policy, bucket privat (bila storage ada)", { skip }, async () => {
  const { db } = await freshDb();
  for (const f of ["jsky_claim_worker(uuid)", "jsky_assign(uuid,uuid,numeric,text)", "jsky_finish_order(uuid,int)", "jsky_handover(uuid,text,uuid,uuid,numeric,text,text,jsonb,uuid)", "jsky_mark_paid(uuid,date,numeric,numeric,timestamptz,text,uuid,jsonb)", "jsky_resign_finalize(uuid,numeric,numeric,uuid)", "jsky_cred_purge_due(int)"]) {
    const a = await q1(db, `select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b, has_function_privilege('service_role','public.${f}','execute') c`);
    assert.deepEqual([a.a, a.b, a.c], [false, false, true], f);
  }
  assert.equal((await q1(db, `select count(*)::int n from pg_class where relname in ('jsky_error_logs','jsky_cron_runs') and relrowsecurity`)).n, 2);
  assert.equal((await q1(db, `select count(*)::int n from pg_policies where tablename like 'jsky\\_%'`)).n, 0);
  // storage stub → bucket privat + policy service_role
  await db.exec(`create schema storage; create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid, bucket_id text); alter table storage.objects enable row level security;`);
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121504_jsky_tahap_b.sql"), "utf8"));
  const b = await q1(db, `select public, file_size_limit from storage.buckets where id='joki-proof'`);
  assert.deepEqual([b.public, Number(b.file_size_limit)], [false, 5242880]);
  const pol = (await db.query(`select roles::text r from pg_policies where schemaname='storage' and tablename='objects'`)).rows;
  assert.deepEqual(pol.map((p) => p.r), ["{service_role}"]);
  // rollback bersih
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121504_jsky_tahap_b_rollback.sql"), "utf8"));
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname in ('jsky_assign','jsky_handover')`)).n, 0);
});

test("HTTP bridge Joki: tanda tangan path lain ditolak, replay ditolak, 503 tanpa flag, pembeli tulis ditolak saat bayangan", async () => {
  process.env.GATEWAY_BRIDGE_SECRET = "s3cret-test";
  const sign = (body, p) => {
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    const digest = crypto.createHash("sha256").update(body, "utf8").digest("base64");
    const raw = [`Request-Id:${id}`, `Request-Timestamp:${ts}`, `Digest:${digest}`, `Request-Path:${p}`].join("\n");
    return { signature: `HMACSHA256=${crypto.createHmac("sha256", "s3cret-test").update(raw, "utf8").digest("base64")}`, "request-id": id, "request-timestamp": ts };
  };
  const call = async (handler, body, p) => {
    const out = [];
    const bodyStr = JSON.stringify(body);
    const req = { headers: sign(bodyStr, p) };
    await handler(req, null, { readBody: async () => bodyStr, respond: (_r, s, b) => out.push([s, b]) });
    return { out, req, bodyStr };
  };
  const saved = { e: process.env.JOKI_ENABLED, s: process.env.JOKI_SHADOW };
  try {
    process.env.JOKI_ENABLED = "true";
    const body = { action: "me", params: {}, actor: { user_id: crypto.randomUUID() } };
    assert.equal((await call(API.handleJokiWorkerAction, body, "/worker/action")).out[0][0], 401); // tanda tangan path Heart
    assert.equal((await call(API.handleJokiWorkerAction, body, "/admin/action")).out[0][0], 401);
    assert.equal((await call(API.handleJokiBuyer, { action: "buyer_view", params: { order_id: crypto.randomUUID() } }, API.WORKER_PATH)).out[0][0], 401);
    // replay Request-Id
    const first = await call(API.handleJokiWorkerAction, { action: "tidak_ada", actor: { user_id: crypto.randomUUID() } }, API.WORKER_PATH);
    assert.equal(first.out[0][0], 400);
    const again = [];
    await API.handleJokiWorkerAction(first.req, null, { readBody: async () => first.bodyStr, respond: (_r, s) => again.push(s) });
    assert.deepEqual(again, [401]);
    process.env.JOKI_SHADOW = "true";
    const sh = await call(API.handleJokiBuyer, { action: "buyer_refund_request", params: { order_id: crypto.randomUUID(), verified: true } }, API.BUYER_PATH);
    assert.equal(sh.out[0][0], 403);
    const shw = await call(API.handleJokiWorkerAction, { action: "proof_commit", params: {}, actor: { user_id: crypto.randomUUID() } }, API.WORKER_PATH);
    assert.equal(shw.out[0][0], 403);
    delete process.env.JOKI_ENABLED;
    assert.equal((await call(API.handleJokiWorkerAction, body, API.WORKER_PATH)).out[0][0], 503);
  } finally {
    process.env.JOKI_ENABLED = saved.e ?? "";
    process.env.JOKI_SHADOW = saved.s ?? "";
  }
});

// ═══ TAHAP C (web) — sisi DB & VPS ═══════════════════════════
const ordRow = (id, extra = {}) => ({ id, order_code: `JK-${id.slice(0, 8)}`, game_slug: "joki-sky", game_name: "Joki Sky", product_name: "Eden Run", product_price_idr: 5000, subtotal_idr: 5000, total_idr: 5000, supplier: "joki-sky", phone: "081200000009", status: "pending_payment", payment_method: "qris_gopay", qty: 1, custom_data: { login_method: "Via Login" }, ...extra });
const jRow = (extra = {}) => ({ items: [{ service: "Eden Run", category: "other", qty: 1, days: null, unit_idr: 5000, unit_usd: 0.4 }], product_label: "Eden Run", login_method: "login", login_platform: "Steam", schedule: "after", customer_name: "Ana", contact: "081200000009", contact_type: "WhatsApp", inrush: false, rush_bonus_idr: 0, rush_count: 0, promo_gifts: [], worker_cost_snap: 3000, rates_version: "2026-12-15 09:00:00", ...extra });

test("SQL 1505: jsky_create_checkout atomik (orders + jsky_orders + jsky_credentials), kredensial wajib/terlarang sesuai metode", { skip }, async () => {
  const { db } = await freshDb();
  // anti-spam diuji terpisah; di sini dua checkout kontak sama memang disengaja
  await db.exec(`update public.jsky_settings set value='0' where key='dup_block_seconds'; update public.jsky_settings set value='10' where key='max_unpaid_per_contact';`);
  const id = uid();
  const ct = C.encryptCred({ platform: "Steam", login: "b@x.com", password: "Rahasia#1", oid: id }, KEYS.publicKeyB64);
  const r = await q1(db, `select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3) r`, [JSON.stringify(ordRow(id)), JSON.stringify(jRow()), ct]);
  assert.deepEqual(r.r, { ok: true, order_id: id });
  const o = await q1(db, `select status::text st, total_idr::int t, game_slug, created_at is not null c from public.orders where id=$1`, [id]);
  assert.deepEqual(o, { st: "pending_payment", t: 5000, game_slug: "joki-sky", c: true }); // default kolom tetap jalan
  const j = await q1(db, `select queue_status, source, login_method, login_platform, friend_code, worker_cost_snap::int snap, verify_fail from public.jsky_orders where order_id=$1`, [id]);
  assert.deepEqual(j, { queue_status: "waiting", source: "web", login_method: "login", login_platform: "Steam", friend_code: null, snap: 3000, verify_fail: 0 });
  const cr = await q1(db, `select ciphertext from public.jsky_credentials where order_id=$1`, [id]);
  assert.equal(cr.ciphertext, ct);
  assert.equal(C.decryptCred(cr.ciphertext, { orderId: id, env: ENV }).password, "Rahasia#1");
  // tidak ada teks biasa di baris mana pun
  const all = JSON.stringify((await db.query(`select o.*, j.* from public.orders o join public.jsky_orders j on j.order_id=o.id`)).rows);
  assert.doesNotMatch(all, /Rahasia#1|b@x\.com/);
  // Via Login tanpa ciphertext → ditolak, TIDAK ada baris yatim
  const id2 = uid();
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2)), JSON.stringify(jRow()), null]), /kredensial terenkripsi wajib/);
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2)), JSON.stringify(jRow()), "plain|||pw"]), /kredensial terenkripsi wajib/);
  // Via Gandeng membawa kredensial → ditolak
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2)), JSON.stringify(jRow({ login_method: "gandeng", friend_code: "ABCD" })), ct]), /tidak membawa kredensial/);
  // game lain / status lain ditolak
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2, { game_slug: "heart-sky-service" })), JSON.stringify(jRow({ login_method: "gandeng" })), null]), /bukan order joki-sky/);
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2, { status: "paid" })), JSON.stringify(jRow({ login_method: "gandeng" })), null]), /pending_payment/);
  // bentrok unik orders (23505) → batal utuh (jsky_orders tidak tersisa)
  await assert.rejects(db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, $3)`, [JSON.stringify(ordRow(id2, { order_code: ordRow(id).order_code })), JSON.stringify(jRow({ login_method: "gandeng", friend_code: "ABCD", product_label: "Shard Run" })), null]), (e) => e.code === "23505");
  assert.equal((await q1(db, `select count(*)::int n from public.orders where id=$1`, [id2])).n, 0);
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_orders where order_id=$1`, [id2])).n, 0);
  // Via Gandeng tanpa kredensial → ok, friend code tersimpan, platform dibuang
  const g = await q1(db, `select public.jsky_create_checkout($1::jsonb, $2::jsonb, null) r`, [JSON.stringify(ordRow(id2)), JSON.stringify(jRow({ login_method: "gandeng", friend_code: "ABCD-EFGH", login_platform: "Steam", product_label: "Shard Run" }))]);
  assert.equal(g.r.ok, true);
  assert.deepEqual(await q1(db, `select friend_code, login_platform from public.jsky_orders where order_id=$1`, [id2]), { friend_code: "ABCD-EFGH", login_platform: null });
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_credentials where order_id=$1`, [id2])).n, 0);
  // verifikasi pembeli: 3 gagal (max 3) → terkunci; benar saat terkunci tetap terkunci
  assert.equal((await q1(db, `select public.jsky_verify_result($1, false, 3, 60) u`, [id])).u, null);
  assert.equal((await q1(db, `select public.jsky_verify_result($1, false, 3, 60) u`, [id])).u, null);
  assert.notEqual((await q1(db, `select public.jsky_verify_result($1, false, 3, 60) u`, [id])).u, null);
  assert.notEqual((await q1(db, `select public.jsky_verify_locked($1) u`, [id])).u, null);
  assert.notEqual((await q1(db, `select public.jsky_verify_result($1, true, 3, 60) u`, [id])).u, null);
  await db.query(`update public.jsky_orders set verify_locked_until = now() - interval '1 minute' where order_id=$1`, [id]);
  assert.equal((await q1(db, `select public.jsky_verify_result($1, true, 3, 60) u`, [id])).u, null);
  assert.equal((await q1(db, `select verify_fail from public.jsky_orders where order_id=$1`, [id])).verify_fail, 0);
  // hak akses: service_role saja
  for (const f of ["jsky_create_checkout(jsonb,jsonb,text)", "jsky_verify_result(uuid,boolean,integer,integer)", "jsky_verify_locked(uuid)"]) {
    const a = await q1(db, `select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b, has_function_privilege('service_role','public.${f}','execute') c`);
    assert.deepEqual([a.a, a.b, a.c], [false, false, true], f);
  }
  // rollback bersih
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121505_jsky_tahap_c_rollback.sql"), "utf8"));
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname in ('jsky_create_checkout','jsky_verify_result','jsky_verify_locked','jsky_contact_key')`)).n, 0);
});

test("Tahap C (QC B): refund — flip status gagal → pesan 'status berubah' (bukan 'tidak bisa dikembalikan'); jatah voucher per pembeli dilepas", { skip }, async () => {
  const t = await setupAll();
  await addWorker(t.db, "Bayu");
  await t.db.exec(`alter table public.vouchers_claimed add column user_id uuid, add column voucher_code text, add column used_at timestamptz;
    insert into public.vouchers (code, used_count) values ('HEMAT', 1)`);
  const buyer = await addUser(t.db, "buyer@b.test");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }], userId: buyer });
  await t.db.query(`update public.orders set voucher_code='HEMAT', voucher_discount_idr=500 where id=$1`, [o.id]);
  await t.db.query(`insert into public.vouchers_claimed (user_id, voucher_code, used_at, used_order_id) values ($1,'HEMAT',now(),$2)`, [buyer, o.id]);
  await route();
  // Balapan: status order berubah di tengah jalan → UPDATE ke 'failed' tidak mengenai baris (flip gagal).
  await t.db.exec(`create function public.t_skip_fail() returns trigger language plpgsql as $f$ begin if new.status = 'failed' then return null; end if; return new; end $f$;
    create trigger t_skip_fail before update on public.orders for each row execute function public.t_skip_fail();`);
  const r1 = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: o.id, mode: "manual" }, adminActor);
  await t.db.exec(`drop trigger t_skip_fail on public.orders;`);
  assert.equal(r1.ok, false);
  assert.match(r1.message, /Status order berubah, muat ulang/);
  assert.doesNotMatch(t.alerts.at(-1), /TIDAK bisa dikembalikan/);
  assert.match(t.alerts.at(-1), /uang belum dipindah/);
  assert.equal((await q1(t.db, `select queue_status q from public.jsky_orders where order_id=$1`, [o.id])).q, "running"); // antrean dikembalikan
  // sukses → used_count −1 dan klaim per pembeli dilepas (hanya baris order ini)
  await t.db.query(`update public.orders set status='fulfilling' where id=$1`, [o.id]);
  const r2 = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: o.id, mode: "manual" }, adminActor);
  assert.equal(r2.ok, true, r2.message);
  assert.equal((await q1(t.db, `select used_count from public.vouchers where code='HEMAT'`)).used_count, 0);
  assert.deepEqual(await q1(t.db, `select used_at, used_order_id from public.vouchers_claimed where user_id=$1`, [buyer]), { used_at: null, used_order_id: null });
});

test("Tahap C: panel worker — kontak pembeli utuh (tanpa email), rincian upah per order + finance (my_payroll_detail, baca)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }], contact: "081234567890" });
  await route();
  const q = await A.JOKI_WORKER_ACTIONS.my_queue(bayu, {}, actorOf(bayu));
  assert.equal(q.data.orders[0].contact, "081234567890"); // utuh seperti Heart (owner 16/12)
  const d = await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id }, actorOf(bayu));
  assert.equal(d.data.order.contact, "081234567890");
  assert.doesNotMatch(JSON.stringify([q.data, d.data]), /price_idr|total_idr|voucher|@/);
  await t.db.query(`insert into public.jsky_finance (worker_id, happened_at, kind, amount_idr, note) values ($1, $2, 'bonus', 2500, 'rajin')`, [bayu.id, T0.toISOString()]);
  A._setDeps({});
  const mk = L.monthKeyWib(T0);
  const pd = await A.JOKI_WORKER_ACTIONS.my_payroll_detail(bayu, { month: mk }, actorOf(bayu));
  assert.equal(pd.ok, true, pd.message);
  assert.equal(pd.data.orders.length, 1);
  assert.equal(pd.data.orders[0].order_id, o.id);
  assert.equal(pd.data.orders[0].share_idr, 6000);
  assert.deepEqual(pd.data.finance.map((f) => [f.kind, f.amount_idr, f.note]), [["bonus", 2500, "rajin"]]);
  assert.equal(pd.data.summary.delivery, 6000);
  assert.equal((await A.JOKI_WORKER_ACTIONS.my_payroll_detail(bayu, { month: "2026-1" }, actorOf(bayu))).status, 400);
  assert.equal(A.JOKI_WORKER_READ_ACTIONS.has("my_payroll_detail"), true);
  // agregat payroll tidak berubah karena opsi rincian
  const model = await A.payrollModel(true);
  assert.deepEqual(L.payrollMonthly("Bayu", model), L.payrollMonthly("Bayu", model, { rows: [], fin: [] }));
});

test("Tahap C: dueToday — perlu upload hari ini (belum ada foto sejak reset, slot belum penuh, jadwal after mulai besok)", () => {
  const slots = { services: [{ service: "CR", total: 7, uploaded: 1, slots: [] }], bonusServices: [], bonus: [] };
  const last = Date.parse("2026-12-15T07:00:00Z"); // 14:00 WIB
  const j = { queue_status: "running", schedule: "before", assigned_at: "2026-12-14T03:00:00Z" };
  assert.deepEqual(L.dueToday({ j, slots, proofs: [{ uploaded_at: "2026-12-15T06:00:00Z" }], lastResetMs: last }), { uploaded_today: 0, due_today: true });
  assert.equal(L.dueToday({ j, slots, proofs: [{ uploaded_at: "2026-12-15T08:00:00Z" }], lastResetMs: last }).due_today, false);
  assert.equal(L.dueToday({ j, slots, proofs: [{ uploaded_at: "2026-12-15T08:00:00Z", deleted_at: "x" }], lastResetMs: last }).due_today, true);
  assert.equal(L.dueToday({ j: { ...j, schedule: "after", assigned_at: "2026-12-15T09:00:00Z" }, slots, proofs: [], lastResetMs: last }).due_today, false);
  assert.equal(L.dueToday({ j: { ...j, schedule: "after", assigned_at: "2026-12-15T02:00:00Z" }, slots, proofs: [], lastResetMs: last }).due_today, true);
  assert.equal(L.dueToday({ j, slots: { services: [{ service: "CR", total: 1, uploaded: 1, slots: [] }], bonusServices: [], bonus: [] }, proofs: [], lastResetMs: last }).due_today, false);
});

test("SQL 1505: anti-spam ATOMIK di jsky_create_checkout (kunci per kontak ternormalisasi): checkout paralel kontak sama → satu lolos; maks unpaid & per jam", { skip }, async () => {
  const { db } = await freshDb();
  const gand = (contact, label = "Eden Run") => jRow({ login_method: "gandeng", friend_code: "ABCD", contact, product_label: label });
  const call = (id, contact, label) => db.query(`select public.jsky_create_checkout($1::jsonb, $2::jsonb, null) r`, [JSON.stringify(ordRow(id, { phone: contact })), JSON.stringify(gand(contact, label))]);
  // normalisasi kontak sama dengan lama: +62 / 0 / spasi / strip dianggap sama
  assert.equal((await q1(db, `select public.jsky_contact_key('+62 812-0000-0009') a, public.jsky_contact_key('0812 0000 0009') b, public.jsky_contact_key('Ana@Mail.com') c`)).a, "81200000009");
  assert.equal((await q1(db, `select public.jsky_contact_key('0812 0000 0009') b`)).b, "81200000009");
  // paralel: dua checkout kontak sama (tulisan beda) → satu sukses, satu ditolak 'duplicate'
  const ids = [uid(), uid(), uid()];
  const res = await Promise.allSettled([call(ids[0], "081200000009"), call(ids[1], "+6281200000009", "Shard Run"), call(ids[2], "0812-0000-0009", "WL Collection")]);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of res.filter((x) => x.status === "rejected")) assert.match(r.reason.message, /jsky_spam:duplicate:JK-/);
  assert.equal((await q1(db, `select count(*)::int n from public.orders`)).n, 1);
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_orders`)).n, 1);
  // tanpa blok 60 dtk: unpaid produk sama ditolak, lalu maks 2 unpaid per kontak
  await db.exec(`update public.jsky_settings set value='0' where key='dup_block_seconds'`);
  const ok1 = res.findIndex((r) => r.status === "fulfilled");
  await assert.rejects(call(uid(), "081200000009", "Eden Run"), /jsky_spam:same_unpaid/);
  assert.equal((await call(uid(), "081200000009", ok1 === 0 ? "Shard Run" : "Eden Run")).rows[0].r.ok, true);
  await assert.rejects(call(uid(), "081200000009", "Open Shrine"), /jsky_spam:max_unpaid:2/);
  // kontak lain tidak terpengaruh; maks per jam
  await db.exec(`update public.jsky_settings set value='100' where key='max_unpaid_per_contact'; update public.jsky_settings set value='3' where key='max_orders_per_hour'`);
  assert.equal((await call(uid(), "089900000001", "Eden Run")).rows[0].r.ok, true);
  assert.equal((await call(uid(), "081200000009", "Open Shrine")).rows[0].r.ok, true);
  await assert.rejects(call(uid(), "081200000009", "Dye Run"), /jsky_spam:per_hour:3/);
  // order yang dibatalkan tidak dihitung sebagai unpaid/dobel
  assert.equal((await q1(db, `select count(*)::int n from public.jsky_orders where public.jsky_contact_key(contact)='81200000009'`)).n, 3);
});

// ═══ TAHAP 2 (perbaikan race & guard) ═══════════════════════
const setReset = async (t, h = 15) => {
  await t.db.query(`insert into public.jsky_settings (key, value) values ('reset_hour_wib', $1) on conflict (key) do update set value = excluded.value`, [String(h)]);
  A._setDeps({}); // buang cache settings
};
const getUrl = async (t, w, o, svc, day, bonus = false) => {
  await clampAssigned();
  return A.JOKI_WORKER_ACTIONS.proof_upload_url(w, { order_id: o, service: svc, day, is_bonus: bonus }, actorOf(w));
};
async function upload(t, w, o, svc, day, bonus = false) {
  const u = await getUrl(t, w, o, svc, day, bonus);
  if (!u.ok) return u;
  t.storage.from("joki-proof")._put(u.data.path);
  const c = await A.JOKI_WORKER_ACTIONS.proof_commit(w, { order_id: o, service: svc, day, is_bonus: bonus, path: u.data.path }, actorOf(w));
  return { ...c, path: u.data.path };
}
// Bungkus klien DB: jalankan hook TEPAT sebelum RPC tertentu (simulasi request lain di sela langkah).
function hookRpc(t, fnName, hook) {
  const base = pgSupabase(t.db, { storage: t.storage });
  let pending = hook;
  A._setDeps({
    db: {
      ...base,
      rpc: async (fn, a) => {
        if (fn === fnName && pending) {
          const h = pending;
          pending = null;
          await h();
        }
        return base.rpc(fn, a);
      },
    },
  });
}

test("Tahap 2 #1: refund vs upload bukti — cek slot + ubah status atomik; insert bukti hanya order running milik worker efektif", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  // (a) foto masuk DI SELA cek JS dan perubahan status → refund ditolak, status tidak berubah
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }, { name: "Shard Run" }] });
  await route();
  hookRpc(t, "jsky_refund_lock", async () => {
    await t.db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path, source) values ($1,$2,'Eden Run',1,$3,'live')`, [o.id, bayu.id, `${o.id}/eden-run/1-${uid()}.jpg`]);
  });
  const r = await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: o.id, mode: "manual" }, adminActor);
  assert.equal(r.ok, false);
  assert.match(r.message, /sudah mulai \(1 slot/);
  const s = await q1(t.db, `select j.queue_status q, j.complaint, o.status::text st, o.refunded_at from public.jsky_orders j join public.orders o on o.id=j.order_id where j.order_id=$1`, [o.id]);
  assert.deepEqual([s.q, s.complaint, s.st, s.refunded_at], ["running", null, "fulfilling", null]);
  // foto bonus saja (tidak dihitung fullRefundBlock JS) tetap memblokir di RPC
  const ob = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await route();
  await t.db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, is_bonus, storage_path, source) values ($1,$2,'X',1,true,$3,'live')`, [ob.id, bayu.id, `${ob.id}/bonus-x/1-${uid()}.jpg`]);
  A._setDeps({ db: pgSupabase(t.db, { storage: t.storage }) });
  assert.match((await A.JOKI_ADMIN_ACTIONS.jsky_refund_full({ order_id: ob.id, mode: "manual" }, adminActor)).message, /sudah mulai/);
  // (b) refund menang dulu → commit bukti sesudahnya ditolak RPC, file dibuang, tidak ada baris
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }, { name: "Shard Run" }] });
  await route();
  const u = await getUrl(t, bayu, o2.id, "Eden Run", 1);
  t.storage.from("joki-proof")._put(u.data.path);
  hookRpc(t, "jsky_proof_insert", async () => {
    const lk = await t.db.query(`select public.jsky_refund_lock($1, 'running') r`, [o2.id]);
    assert.equal(lk.rows[0].r.ok, true);
  });
  const c = await A.JOKI_WORKER_ACTIONS.proof_commit(bayu, { order_id: o2.id, service: "Eden Run", day: 1, path: u.data.path }, actorOf(bayu));
  assert.equal(c.ok, false);
  assert.match(c.message, /cancelled|refund/);
  assert.equal(t.storage.from("joki-proof")._has(u.data.path), false);
  assert.equal((await q1(t.db, `select count(*)::int n from public.jsky_proofs where order_id=$1`, [o2.id])).n, 0);
  // (c) RPC langsung: bukan worker efektif / bukan running / worker nonaktif
  A._setDeps({ db: pgSupabase(t.db, { storage: t.storage }) });
  const elia = await addWorker(t.db, "Elia");
  const o3 = await addOrder(t.db, { services: [{ name: "Eden Run" }, { name: "Shard Run" }] });
  await t.db.query(`update public.jsky_orders set worker_id=$2, split_worker_id=$3, queue_status='running' where order_id=$1`, [o3.id, bayu.id, elia.id]);
  await t.db.query(`update public.orders set status='fulfilling' where id=$1`, [o3.id]);
  const ins = async (w, svc = "Eden Run", day = 1) => (await t.db.query(`select public.jsky_proof_insert($1,$2,$3,$4,false,$5,null,null,null) r`, [o3.id, w, svc, day, `${o3.id}/x/${day}-${uid()}.jpg`])).rows[0].r;
  assert.equal((await ins(bayu.id)).code, "not_holder"); // worker asli setelah split
  assert.equal((await ins(elia.id)).ok, true);
  assert.equal((await ins(elia.id)).code, "duplicate");
  await t.db.query(`update public.jsky_orders set queue_status='done' where order_id=$1`, [o3.id]);
  assert.equal((await ins(elia.id, "Shard Run")).code, "not_running");
  // refund_lock: status tidak cocok (stale) / sudah refund
  assert.equal((await q1(t.db, `select public.jsky_refund_lock($1, 'running') r`, [o3.id])).r.code, "stale");
  assert.equal((await q1(t.db, `select public.jsky_refund_lock($1, 'running') r`, [o2.id])).r.code, "stale");
});

test("Tahap 2 #2: proof_delete hanya worker efektif + order running (split/reassign/waiting ditolak)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  await t.db.query(`update public.jsky_workers set open_cr=false, open_other=false where id=$1`, [elia.id]);
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route(); // Bayu
  await t.db.query(`update public.jsky_workers set open_cr=true, open_other=true where id=$1`, [elia.id]);
  const c = await upload(t, bayu, o.id, "Eden Run", 1);
  assert.equal(c.ok, true, c.message);
  // split ke Elia → Bayu (pengunggah) tidak boleh hapus lagi
  const sp = await A.JOKI_ADMIN_ACTIONS.jsky_split({ order_id: o.id, worker_id: elia.id }, adminActor);
  assert.equal(sp.ok, true, sp.message);
  const d1 = await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: c.data.proof_id }, actorOf(bayu));
  assert.equal(d1.status, 403);
  assert.match(d1.message, /tidak kamu pegang/);
  assert.equal(await q1(t.db, `select deleted_at from public.jsky_proofs where id=$1`, [c.data.proof_id]).then((x) => x.deleted_at), null);
  // Elia (worker efektif) tetap tidak boleh menghapus foto Bayu
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_delete(elia, { proof_id: c.data.proof_id }, actorOf(elia))).status, 403);
  // order non-running (waiting) → ditolak
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await t.db.query(`update public.jsky_orders set worker_id=$2, queue_status='running' where order_id=$1`, [o2.id, bayu.id]);
  await t.db.query(`update public.orders set status='fulfilling' where id=$1`, [o2.id]);
  const c2 = await upload(t, bayu, o2.id, "Eden Run", 1);
  await t.db.query(`update public.jsky_orders set queue_status='waiting' where order_id=$1`, [o2.id]);
  assert.match((await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: c2.data.proof_id }, actorOf(bayu))).message, /tidak bisa dihapus/);
  await t.db.query(`update public.jsky_orders set queue_status='running' where order_id=$1`, [o2.id]);
  // race: split masuk TEPAT sebelum RPC hapus → RPC menolak (not_holder), foto & file tetap
  hookRpc(t, "jsky_proof_delete", async () => {
    await t.db.query(`update public.jsky_orders set split_worker_id=$2 where order_id=$1`, [o2.id, elia.id]);
  });
  const d2 = await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: c2.data.proof_id }, actorOf(bayu));
  assert.equal(d2.status, 403);
  assert.equal(t.storage.from("joki-proof")._has(c2.path), true);
  assert.equal((await q1(t.db, `select deleted_at from public.jsky_proofs where id=$1`, [c2.data.proof_id])).deleted_at, null);
  // jalur normal tetap jalan
  A._setDeps({ db: pgSupabase(t.db, { storage: t.storage }) });
  await t.db.query(`update public.jsky_orders set split_worker_id=null where order_id=$1`, [o2.id]);
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: c2.data.proof_id }, actorOf(bayu))).ok, true);
  assert.equal(t.storage.from("joki-proof")._has(c2.path), false);
});

test("Parity 16/12 #3: susulan boleh — slot terisi per layanan ≤ jumlah hari Sky sejak diterima (hari diterima = hari 1); bonus terpisah; RPC atomik", { skip }, async () => {
  const t = await setupAll();
  await setReset(t, 15);
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "1 Week CR Grey" }, { name: "Eden Run", qty: 2 }] });
  await route(); // diterima 09:00 WIB 15/12 (hari Sky 14/12 15:00 → 15/12 15:00) = hari ke-1
  // hari 1: CR day 1 OK, CR day 2 ditolak (cap 1), Eden (layanan lain) OK
  assert.equal((await upload(t, bayu, o.id, "CR", 1)).ok, true);
  const no = await getUrl(t, bayu, o.id, "CR", 2);
  assert.equal(no.status, 400);
  assert.match(no.message, /sudah 1 slot = jumlah hari Sky sejak order diterima \(1 hari\).*15:00 WIB/);
  assert.equal((await upload(t, bayu, o.id, "Eden Run", 1)).ok, true);
  // 14:59 WIB masih hari 1; 15:00 WIB hari 2
  t.setNow("2026-12-15T07:59:00Z");
  assert.equal((await getUrl(t, bayu, o.id, "CR", 2)).status, 400);
  // libur 2 hari → hari ke-4 (17/12 15:00 WIB): boleh susul CR day 2, 3, 4 sekaligus, day 5 ditolak
  t.setNow("2026-12-17T08:01:00Z");
  for (const d of [2, 3, 4]) assert.equal((await upload(t, bayu, o.id, "CR", d)).ok, true, `CR ${d}`);
  assert.match((await getUrl(t, bayu, o.id, "CR", 5)).message, /sudah 4 slot.*\(4 hari\)/);
  // tampilan worker: cap & tertinggal
  const q = (await A.JOKI_WORKER_ACTIONS.my_queue(bayu)).data.orders.find((x) => x.order_id === o.id);
  assert.equal(q.upload_cap, 4);
  assert.equal(q.behind, 1); // Eden Run: min(2,4) − 1
  // dihapus → slot kosong lagi → boleh unggah ulang di hari yang sama
  const del = (await q1(t.db, `select id from public.jsky_proofs where order_id=$1 and service='CR' and day=4`, [o.id])).id;
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: del }, actorOf(bayu))).ok, true);
  assert.equal((await upload(t, bayu, o.id, "CR", 4)).ok, true);
  // foto lama (migrasi) ikut dihitung sebagai slot terisi
  await t.db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, legacy_url, source, uploaded_at) values ($1,$2,'Eden Run',2,'https://lh3.example/x','migrated',$3)`, [o.id, bayu.id, "2026-12-17T08:10:00Z"]);
  // RPC: batas atomik (p_max_slots) → day_cap; tanpa p_max_slots & p_day_start = tanpa batas hari
  const ins = async (day, max) => (await t.db.query(`select public.jsky_proof_insert(p_order=>$1,p_worker=>$2,p_service=>'CR',p_day=>$3,p_is_bonus=>false,p_path=>$4,p_notes=>null,p_by=>null,p_max_slots=>$5) r`, [o.id, bayu.id, day, `${o.id}/cr/${day}-${uid()}.jpg`, max])).rows[0].r;
  assert.equal((await ins(5, 4)).code, "day_cap");
  assert.equal((await ins(5, 5)).ok, true);
  // kompatibel VPS lama: p_day_start tetap membatasi 1/hari
  const start = A.skyDayStart(new Date("2026-12-17T09:00:00Z"), 15).toISOString();
  assert.equal((await t.db.query(`select public.jsky_proof_insert($1,$2,'CR',6,false,$3,null,null,$4,$5) r`, [o.id, bayu.id, `${o.id}/cr/6-${uid()}.jpg`, start, "2026-12-17T09:00:00Z"])).rows[0].r.code, "day_limit");
  // logika murni
  assert.equal(L.elapsedSkyDays("2026-12-15T02:00:00Z", new Date("2026-12-15T07:59:00Z"), 15), 1);
  assert.equal(L.elapsedSkyDays("2026-12-15T02:00:00Z", new Date("2026-12-15T08:00:00Z"), 15), 2);
  assert.equal(L.elapsedSkyDays("2026-12-15T09:00:00Z", new Date("2026-12-15T09:30:00Z"), 15), 1); // diterima setelah reset
  assert.equal(L.elapsedSkyDays(null, new Date(), 15), null);
  assert.equal(A.skyDayStart(new Date("2026-12-15T07:59:00Z"), 15).toISOString(), "2026-12-14T08:00:00.000Z");
  const slots = { services: [{ service: "CR", total: 7, uploaded: 2 }], bonusServices: [{ service: "CR", total: 3, uploaded: 0 }] };
  assert.equal(L.slotUploadError({ order: { product_label: "1 Week CR Grey", promo_gifts: [] }, slots: { ...slots, services: [{ service: "CR", total: 7, uploaded: 2, slots: [] }], bonus: [] }, service: "CR", day: 3, isBonus: false, others: [], cap: 2 }) != null, true);
  assert.equal(L.uploadedCount(slots, "CR", true), 0); // bonus = layanan terpisah
  assert.equal(L.uploadBehind(slots, 2), 2);
  assert.equal(L.uploadBehind(slots, null), 0);
  // uploadedThisSkyDay (aturan lama) tetap ada untuk kompatibilitas
  const ps = [{ service: "CR", is_bonus: false, uploaded_at: "2026-12-15T09:00:00Z", source: "live" }];
  assert.equal(L.uploadedThisSkyDay(ps, "CR", false, Date.parse("2026-12-15T08:00:00Z")), true);
});

test("Parity 16/12 #3b: auto-complete tetap jalan dengan batas hari (slot terakhir di hari berikutnya); bonus pakai batas sendiri", { skip }, async () => {
  const t = await setupAll();
  await setReset(t, 15);
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await route();
  assert.equal((await upload(t, bayu, o.id, "Eden Run", 1)).data.completed, false);
  assert.match((await getUrl(t, bayu, o.id, "Eden Run", 2)).message, /hari Sky/);
  t.setNow(T0.getTime() + 864e5);
  assert.equal((await upload(t, bayu, o.id, "Eden Run", 2)).data.completed, true);
  assert.equal((await q1(t.db, `select queue_status from public.jsky_orders where order_id=$1`, [o.id])).queue_status, "done");
});

test("Parity 16/12: VPS tetap bisa upload bila migrasi 2026121601 belum di-apply (fallback tanpa p_max_slots)", () => {
  assert.equal(A.isMissingRpcSignature({ code: "PGRST202", message: "Could not find the function public.jsky_proof_insert(...)" }), true);
  assert.equal(A.isMissingRpcSignature({ message: "function public.jsky_proof_insert(p_max_slots => integer) does not exist" }), true);
  assert.equal(A.isMissingRpcSignature({ message: "permission denied" }), false);
  assert.equal(A.isMissingRpcSignature(null), false);
});

test("Parity 16/12: admin hapus foto salah (order berjalan, kapan saja, alasan wajib, audit); order selesai ditolak", { skip }, async () => {
  const t = await setupAll();
  await setReset(t, 15);
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const c = await upload(t, bayu, o.id, "Eden Run", 1);
  assert.equal(c.ok, true);
  t.setNow(T0.getTime() + 3 * 864e5); // lewat reset → worker tidak bisa hapus, admin bisa
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_delete(bayu, { proof_id: c.data.proof_id }, actorOf(bayu))).ok, false);
  const ADM = A.JOKI_ADMIN_ACTIONS;
  assert.equal((await ADM.jsky_proof_delete_admin({ proof_id: c.data.proof_id, order_id: o.id }, adminActor)).status, 400); // tanpa alasan
  const r = await ADM.jsky_proof_delete_admin({ proof_id: c.data.proof_id, order_id: o.id, reason: "foto salah order" }, adminActor);
  assert.equal(r.ok, true, r.message);
  assert.notEqual((await q1(t.db, `select deleted_at from public.jsky_proofs where id=$1`, [c.data.proof_id])).deleted_at, null);
  assert.equal(t.storage.from("joki-proof")._has(c.path), false);
  const au = await q1(t.db, `select action, after from public.admin_audit_log where action='jsky_proof_delete_admin' order by id desc limit 1`);
  assert.equal(au.after.reason, "foto salah order");
  assert.equal((await ADM.jsky_proof_delete_admin({ proof_id: c.data.proof_id, reason: "lagi" }, adminActor)).status, 404);
  // order selesai → ditolak
  const c2 = await upload(t, bayu, o.id, "Eden Run", 1);
  await t.db.query(`update public.jsky_orders set queue_status='done' where order_id=$1`, [o.id]);
  assert.match((await ADM.jsky_proof_delete_admin({ proof_id: c2.data.proof_id, reason: "salah" }, adminActor)).message, /sudah selesai/);
});

test("Parity 16/12: notif order baru gagal → dicoba lagi (cron 15 mnt); status di DB (lintas restart), maks total, sukses tanpa message id = terkirim; split membawa rencana; order migrasi tidak", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  const real = t.notify.sendJoki;
  let fail = true;
  t.notify.sendJoki = async (chat, html) => (fail ? { ok: false, messageId: null } : real(chat, html));
  await route();
  const st = async (id) => q1(t.db, `select worker_tg_message_id m, notify_attempts n, notify_delivered_at d from public.jsky_orders where order_id=$1`, [id]);
  assert.equal((await st(o.id)).m, null);
  // order migrasi lama tanpa message id tidak ikut (migrasi juga menandainya terkirim)
  const m = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.jsky_orders set queue_status='running', worker_id=$2, assigned_at=$3, source='migrated', legacy_record_id='JKS-1' where order_id=$1`, [m.id, bayu.id, T0.toISOString()]);
  t.setNow(T0.getTime() + 60_000); // < 2 menit → belum
  assert.equal((await A.retryAssignNotifs()).data.tried ?? 0, 0);
  // gagal terus: tiap percobaan tercatat di DB; jeda 14 mnt; berhenti di NOTIFY_RETRY.max walau "restart"
  let at = T0.getTime();
  for (let i = 1; i <= A.NOTIFY_RETRY.max + 2; i++) {
    at += 15 * 60_000;
    t.setNow(at);
    A._resetNotifyRetry(); // simulasi restart: tidak ada state di memori
    await A.retryAssignNotifs();
    assert.equal((await st(o.id)).n, Math.min(i, A.NOTIFY_RETRY.max), `percobaan ${i}`);
  }
  // sukses TANPA message id → terkirim, tidak dikirim lagi
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await route();
  t.notify.sendJoki = async () => ({ ok: true, messageId: null });
  t.setNow(at + 15 * 60_000);
  const r1 = await A.retryAssignNotifs();
  assert.equal(r1.data.sent, 1, r1.message);
  assert.notEqual((await st(o2.id)).d, null);
  t.setNow(at + 45 * 60_000);
  assert.equal((await A.retryAssignNotifs()).data.tried, 0);
  // split: notif ulang ke worker split membawa sisa/total (rencana split)
  fail = false;
  t.notify.sendJoki = real;
  const w2 = (await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [o2.id])).worker_id === elia.id ? bayu.id : elia.id;
  await t.db.query(`update public.jsky_orders set split_worker_id=$2, worker_tg_message_id=null, split_history=$3::jsonb where order_id=$1`, [o2.id, w2, JSON.stringify([{ mode: "split", from: "Bayu", to: "Elia", done: 3, total: 7, amount: 100 }])]);
  t.setNow(at + 75 * 60_000);
  const before = t.sent.length;
  assert.equal((await A.retryAssignNotifs()).data.sent, 1);
  const msg = t.sent.slice(before).map((x) => x.html).join("\n");
  assert.match(msg, /SPLIT ORDER/);
  assert.match(msg, /Sisa — <b>4\/7 slot<\/b>/);
  assert.notEqual((await st(o2.id)).m, null);
  assert.deepEqual(A.splitPlanFromHistory({ split_history: [] }), null);
  assert.ok(CRON.cronPlan({ JOKI_ENABLED: "true" }).jobs.some((j) => j[1] === "notify-retry"));
  assert.equal(CRON.cronPlan({ JOKI_ENABLED: "true", JOKI_SHADOW: "true" }).jobs.some((j) => j[1] === "notify-retry"), false);
});

test("Parity 16/12: notifyRetryDue (murni) — worker berbeda mulai dari 0; terkirim/maks/jeda → tidak", () => {
  const now = Date.parse("2026-12-16T10:00:00Z");
  assert.equal(A.notifyRetryDue({ notify_worker_id: null, notify_attempts: 0 }, "w1", now), true);
  assert.equal(A.notifyRetryDue({ notify_worker_id: "w1", notify_delivered_at: "x" }, "w1", now), false);
  assert.equal(A.notifyRetryDue({ notify_worker_id: "w1", notify_attempts: A.NOTIFY_RETRY.max }, "w1", now), false);
  assert.equal(A.notifyRetryDue({ notify_worker_id: "w0", notify_attempts: A.NOTIFY_RETRY.max, notify_delivered_at: "x" }, "w1", now), true); // reassign
  assert.equal(A.notifyRetryDue({ notify_worker_id: "w1", notify_attempts: 1, notify_last_at: "2026-12-16T09:55:00Z" }, "w1", now), false);
});

test("Parity 16/12: antrean pembeli — menunggu worker (scope waiting) vs antrean worker (scope worker)", { skip }, async () => {
  const t = await setupAll();
  const o1 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await route(); // belum ada worker
  const B = A.JOKI_BUYER_ACTIONS;
  assert.deepEqual((await B.buyer_view({ order_id: o2.id, verified: false })).data.queue, { position: 2, total: 2, ahead: 1, scope: "waiting" });
  await addWorker(t.db, "Bayu");
  await route();
  assert.equal((await B.buyer_view({ order_id: o1.id, verified: false })).data.queue.scope, "worker");
});

test("Parity 16/12: admin rincian upah per order (jsky_payroll_detail) + batalkan entri migrasi ditolak", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const ADM = A.JOKI_ADMIN_ACTIONS;
  const r = await ADM.jsky_payroll_detail({ worker_id: bayu.id, month: "2026-12" }, adminActor);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.data.orders, []);
  assert.equal((await ADM.jsky_payroll_detail({ worker_id: uid(), month: "2026-12" })).status, 404);
  const { rows } = await t.db.query(`insert into public.jsky_finance (worker_id, happened_at, kind, amount_idr, legacy_key) values ($1, now(), 'bonus', 1000, 'L:1') returning id`, [bayu.id]);
  assert.match((await ADM.jsky_finance_delete({ id: rows[0].id, reason: "salah" }, adminActor)).message, /migrasi/);
});

test("Batch C 17/12 (C1): catatan finance di tab Upah worker tanpa nama worker lain; admin tetap nama asli", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  await addWorker(t.db, "Elia");
  const at = "2026-12-10T05:00:00Z";
  // catatan LAMA yang sudah tersimpan (split otomatis + ketikan admin) → disaring saat dibaca
  await t.db.query(
    `insert into public.jsky_finance (worker_id, happened_at, kind, amount_idr, note) values
      ($1, $2, 'deduction', 5000, 'Split out 3/7 slot (SKY-1) → Elia'),
      ($1, $2, 'bonus', 2000, 'Split in 3/7 slot (SKY-2) ← Sudah Dihapus'),
      ($1, $2, 'bonus', 1000, 'bantu order elia, bonus untuk Bayu')`,
    [bayu.id, at],
  );
  await A.computePayroll(bayu, { force: true });
  const w = await A.JOKI_WORKER_ACTIONS.my_payroll_detail(bayu, { month: "2026-12" }, actorOf(bayu));
  assert.equal(w.ok, true, w.message);
  const notes = w.data.finance.map((f) => f.note).sort();
  assert.deepEqual(notes, ["Split in 3/7 slot (SKY-2) ← Worker lain", "Split out 3/7 slot (SKY-1) → Worker lain", "bantu order Worker lain, bonus untuk Bayu"]);
  assert.doesNotMatch(JSON.stringify(w.data), /Elia|Sudah Dihapus/i);
  const adm = await A.JOKI_ADMIN_ACTIONS.jsky_payroll_detail({ worker_id: bayu.id, month: "2026-12" }, adminActor);
  assert.ok(adm.data.finance.some((f) => f.note === "Split out 3/7 slot (SKY-1) → Elia"));
  assert.ok(adm.data.finance.some((f) => f.note === "Split in 3/7 slot (SKY-2) ← Sudah Dihapus"));
});

test("Tahap 2 #4: GC file yatim joki-proof (> 2 jam tanpa baris aktif) + batas URL unggah 30/menit; GC hanya cron live", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const kept = await upload(t, bayu, o.id, "Eden Run", 1);
  assert.equal(kept.ok, true);
  await t.db.exec(`create schema if not exists storage; create table if not exists storage.objects (bucket_id text, name text, created_at timestamptz)`);
  const at = (h) => new Date(T0.getTime() - h * 3600_000).toISOString();
  const deletedPath = `${o.id}/eden-run/2-${uid()}.jpg`;
  await t.db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path, source, deleted_at) values ($1,$2,'Eden Run',2,$3,'live',now())`, [o.id, bayu.id, deletedPath]);
  const objs = {
    orphanOld: [`${o.id}/eden-run/3-${uid()}.jpg`, at(3), "joki-proof"],
    orphanNew: [`${o.id}/eden-run/3-${uid()}.jpg`, at(1), "joki-proof"],
    liveOld: [kept.path, at(5), "joki-proof"],
    deletedOld: [deletedPath, at(4), "joki-proof"],
    otherBucket: [`x/${uid()}.jpg`, at(9), "heart-proof"],
  };
  for (const [name, created, b] of Object.values(objs)) {
    await t.db.query(`insert into storage.objects (bucket_id, name, created_at) values ($1,$2,$3)`, [b, name, created]);
    if (b === "joki-proof") t.storage.from("joki-proof")._put(name);
  }
  const g = await A.gcOrphanProofs();
  assert.equal(g.data.removed, 2, g.message);
  const has = (k) => t.storage.from("joki-proof")._has(objs[k][0]);
  assert.deepEqual([has("orphanOld"), has("orphanNew"), has("liveOld"), has("deletedOld")], [false, true, true, false]);
  assert.ok((await q1(t.db, `select count(*)::int n from public.admin_audit_log where action='jsky_proof_gc'`)).n >= 1);
  // tanpa storage.objects (DB tes lain) → kosong, tidak error
  await t.db.exec(`drop table storage.objects`);
  assert.equal((await A.gcOrphanProofs()).data.removed, 0);
  // cron: GC hanya mode live
  assert.ok(CRON.cronPlan({ JOKI_ENABLED: "true" }).jobs.some((j) => j[1] === "proof-gc"));
  assert.equal(CRON.cronPlan({ JOKI_ENABLED: "true", JOKI_SHADOW: "true" }).jobs.some((j) => j[1] === "proof-gc"), false);
  // batas URL unggah per worker: 30/menit (hari Sky berikutnya supaya Eden day 2 boleh)
  t.setNow(T0.getTime() + 864e5);
  A._resetUploadLimit();
  for (let i = 0; i < A.UPLOAD_URL_LIMIT.max; i++) assert.equal((await getUrl(t, bayu, o.id, "Eden Run", 2)).ok, true, `#${i}`);
  const lim = await getUrl(t, bayu, o.id, "Eden Run", 2);
  assert.equal(lim.status, 429);
  assert.match(lim.message, /Terlalu banyak/);
  t.setNow(T0.getTime() + 864e5 + 61_000);
  assert.equal((await getUrl(t, bayu, o.id, "Eden Run", 2)).ok, true);
});

test("Tahap 2 #5: aksi me ke worker hanya kirim shadow {on, last_ok_at} (tanpa error mentah)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  await t.db.query(`insert into public.jsky_settings (key, value) values ('shadow_last_error', 'fetch https://script.google.com/x?key=RAHASIA gagal'), ('shadow_last_ok_at', '2026-12-15T01:00:00.000Z'), ('shadow_last_sync_at', '2026-12-15T01:30:00.000Z') on conflict (key) do update set value = excluded.value`);
  const saved = process.env.JOKI_SHADOW;
  const savedE = process.env.JOKI_ENABLED;
  try {
    process.env.JOKI_ENABLED = "true";
    process.env.JOKI_SHADOW = "true";
    const me = await A.JOKI_WORKER_ACTIONS.me(bayu, {});
    assert.deepEqual(me.data.shadow, { on: true, last_ok_at: "2026-12-15T01:00:00.000Z" });
    assert.doesNotMatch(JSON.stringify(me.data), /RAHASIA|script\.google/);
    // admin tetap melihat detail lengkap
    const adm = await A.JOKI_ADMIN_ACTIONS.jsky_shadow_status({}, adminActor);
    assert.match(adm.data.last_error, /gagal/);
    delete process.env.JOKI_SHADOW;
    assert.deepEqual((await A.JOKI_WORKER_ACTIONS.me(bayu, {})).data.shadow, { on: false });
  } finally {
    if (saved === undefined) delete process.env.JOKI_SHADOW;
    else process.env.JOKI_SHADOW = saved;
    process.env.JOKI_ENABLED = savedE ?? "";
  }
  assert.deepEqual(A.workerShadowView({ on: true, last_sync_at: "a", last_ok_at: null, last_error: "e" }), { on: true, last_ok_at: null });
});

test("Tahap 2 #6: riwayat worker asli tetap memuat order yang di-split (read-only)", { skip }, async () => {
  const t = await setupAll();
  await setReset(t, 15);
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await t.db.query(`update public.jsky_orders set worker_id=$2, queue_status='running', worker_cost_snap=6000, assigned_at=$3 where order_id=$1`, [o.id, bayu.id, T0.toISOString()]);
  await t.db.query(`update public.orders set status='fulfilling' where id=$1`, [o.id]);
  assert.equal((await upload(t, bayu, o.id, "Eden Run", 1)).ok, true);
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_split({ order_id: o.id, worker_id: elia.id }, adminActor)).ok, true);
  t.setNow(T0.getTime() + 864e5);
  assert.equal((await upload(t, elia, o.id, "Eden Run", 2)).data.completed, true);
  const hb = await A.JOKI_WORKER_ACTIONS.my_history(bayu, {});
  const he = await A.JOKI_WORKER_ACTIONS.my_history(elia, {});
  const rb = hb.data.rows.find((r) => r.order_id === o.id);
  const re = he.data.rows.find((r) => r.order_id === o.id);
  assert.ok(rb, "worker asli melihat order split di riwayat");
  assert.deepEqual([rb.split_out, rb.split_in], [true, false]);
  assert.deepEqual([re.split_out, re.split_in], [false, true]);
  assert.equal(hb.data.total, 1);
  // tetap read-only: detail/aksi order untuk worker asli ditolak
  assert.equal((await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id })).status, 404);
  // antrean berjalan tidak ikut memuat order split milik worker lain
  const o2 = await addOrder(t.db, { services: [{ name: "Eden Run" }] });
  await t.db.query(`update public.jsky_orders set worker_id=$2, split_worker_id=$3, queue_status='running' where order_id=$1`, [o2.id, bayu.id, elia.id]);
  assert.equal((await A.JOKI_WORKER_ACTIONS.my_queue(bayu, {})).data.orders.some((x) => x.order_id === o2.id), false);
});

test("Audit 16/12: jsky_finance_add request_id — tanpa tabel klaim tetap jalan; dengan tabel tidak dobel", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const ADM = A.JOKI_ADMIN_ACTIONS;
  const n = async () => Number((await t.db.query("select count(*)::int n from public.jsky_finance where worker_id=$1", [bayu.id])).rows[0].n);
  const rid = "00000000-0000-4000-8000-00000000a001";
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount: 10000, request_id: "x" }, adminActor)).status, 400);
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount: 10000, request_id: rid }, adminActor)).ok, true);
  assert.equal(await n(), 1);
  await t.db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121602_admin_request_claims.sql"), "utf8"));
  const a = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 10000, request_id: rid, pin_verified: true }, adminActor);
  const b = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 10000, request_id: rid, pin_verified: true }, adminActor);
  assert.equal(a.ok, true, a.message);
  assert.equal(b.ok, true, b.message);
  assert.match(b.message, /Sudah diproses sebelumnya/);
  assert.equal(b.data.id, a.data.id);
  assert.equal(await n(), 2);
  // Pesan berbahasa Indonesia dan menyebut persis apa yang tersimpan pertama kali.
  assert.equal(a.message, "payment Rp 10.000 untuk Bayu");
  assert.match(b.message, /Yang tersimpan: payment Rp 10\.000 untuk Bayu/);
  // Id sama tapi nominal diubah → ditolak jelas, tidak ada entri baru.
  const c = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 20000, request_id: rid, pin_verified: true }, adminActor);
  assert.equal(c.status, 409);
  assert.match(c.message, /TIDAK disimpan.*payment Rp 10\.000 untuk Bayu/);
  assert.equal(await n(), 2);
  // Pengulangan tanpa PIN tetap ditolak sebelum menyentuh klaim.
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 10000, request_id: rid }, adminActor)).status, 403);
});

test("Tahap 2 #7: finance — nominal > 0, ≤ Rp50 jt, angka; payment/withdraw wajib PIN (pin_verified dari route web)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const ADM = A.JOKI_ADMIN_ACTIONS;
  for (const amount of [-5000, 0, "abc", NaN, null, "", 50_000_001, Infinity, true]) {
    const r = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount }, adminActor);
    assert.equal(r.status, 400, String(amount));
  }
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount: 50_000_000 }, adminActor)).ok, true);
  const b = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "bonus", amount: 10000 }, adminActor);
  assert.equal(b.ok, true);
  // payment / withdraw tanpa PIN → 403
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 10000 }, adminActor)).status, 403);
  assert.equal((await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "Withdraw", amount: 10000, pin_verified: "true" }, adminActor)).status, 403); // harus boolean true
  const p = await ADM.jsky_finance_add({ worker_id: bayu.id, kind: "payment", amount: 10000, pin_verified: true }, adminActor);
  assert.equal(p.ok, true, p.message);
  // edit: nominal salah → 400; bonus → payment tanpa PIN → 403; ubah entri payment tanpa PIN → 403
  assert.equal((await ADM.jsky_finance_edit({ id: b.data.id, amount: -1 }, adminActor)).status, 400);
  assert.equal((await ADM.jsky_finance_edit({ id: b.data.id, amount: 60_000_000 }, adminActor)).status, 400);
  assert.equal((await ADM.jsky_finance_edit({ id: b.data.id, kind: "payment" }, adminActor)).status, 403);
  assert.equal((await ADM.jsky_finance_edit({ id: p.data.id, amount: 5 }, adminActor)).status, 403);
  assert.equal((await ADM.jsky_finance_edit({ id: p.data.id, kind: "bonus" }, adminActor)).status, 403);
  assert.equal((await ADM.jsky_finance_edit({ id: p.data.id, amount: 9000, pin_verified: true }, adminActor)).ok, true);
  assert.equal((await ADM.jsky_finance_edit({ id: b.data.id, amount: 12000 }, adminActor)).ok, true);
  // hapus payment tanpa PIN → 403 (menaikkan sisa upah); bonus boleh
  assert.equal((await ADM.jsky_finance_delete({ id: p.data.id }, adminActor)).status, 403);
  assert.equal((await ADM.jsky_finance_delete({ id: p.data.id, pin_verified: true }, adminActor)).ok, true);
  assert.equal((await ADM.jsky_finance_delete({ id: b.data.id }, adminActor)).ok, true);
  const rows = (await t.db.query(`select kind, amount_idr::int a from public.jsky_finance order by id`)).rows;
  assert.deepEqual(rows.map((r) => [r.kind, r.a]), [["bonus", 50_000_000]]);
});

test("Tahap 2 #8: worker resigning boleh aksi BACA (antrean/riwayat/upah), aksi tulis tetap ditolak (HTTP bridge)", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await route();
  await t.db.query(`update public.jsky_workers set status='resigning' where id=$1`, [bayu.id]);
  process.env.GATEWAY_BRIDGE_SECRET = "s3cret-test";
  const call = async (action, params = {}) => {
    const bodyStr = JSON.stringify({ action, params, actor: { user_id: bayu.user_id } });
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    const digest = crypto.createHash("sha256").update(bodyStr, "utf8").digest("base64");
    const raw = [`Request-Id:${id}`, `Request-Timestamp:${ts}`, `Digest:${digest}`, `Request-Path:${API.WORKER_PATH}`].join("\n");
    const headers = { signature: `HMACSHA256=${crypto.createHmac("sha256", "s3cret-test").update(raw, "utf8").digest("base64")}`, "request-id": id, "request-timestamp": ts };
    const out = [];
    await API.handleJokiWorkerAction({ headers }, null, { readBody: async () => bodyStr, respond: (_r, s, b) => out.push([s, b]) });
    return { status: out[0][0], body: out[0][1] };
  };
  const saved = { e: process.env.JOKI_ENABLED, s: process.env.JOKI_SHADOW };
  try {
    process.env.JOKI_ENABLED = "true";
    delete process.env.JOKI_SHADOW;
    for (const a of ["me", "my_queue", "my_history", "my_payroll", "my_ratings"]) {
      const r = await call(a);
      assert.equal(r.status, 200, `${a}: ${r.body.message}`);
    }
    assert.equal((await call("my_queue")).body.data.orders.length, 1);
    assert.equal((await call("order_detail", { order_id: o.id })).status, 200);
    for (const [a, p] of [["set_note", { order_id: o.id, note: "x" }], ["proof_upload_url", { order_id: o.id, service: "Eden Run", day: 1 }], ["set_status", { status: "holiday" }], ["reveal_credentials", { order_id: o.id }]]) {
      const r = await call(a, p);
      assert.equal(r.status, 403, a);
      assert.match(r.body.message, /resigning/, a);
    }
    // nonaktif tetap ditolak semua
    await t.db.query(`update public.jsky_workers set status='disabled' where id=$1`, [bayu.id]);
    assert.equal((await call("my_history")).status, 403);
  } finally {
    process.env.JOKI_ENABLED = saved.e ?? "";
    if (saved.s === undefined) delete process.env.JOKI_SHADOW;
    else process.env.JOKI_SHADOW = saved.s;
  }
});

test("Tahap 2: migrasi 2026121506 — fungsi hanya service_role; rollback bersih", { skip }, async () => {
  const { db } = await freshDb();
  // freshDb sudah memuat 2026121601 (jsky_proof_insert 11 argumen, satu overload saja).
  for (const f of ["jsky_refund_lock(uuid,text)", "jsky_proof_insert(uuid,uuid,text,int,boolean,text,text,uuid,timestamptz,timestamptz,int)", "jsky_proof_delete(bigint,uuid,timestamptz,timestamptz)", "jsky_proof_orphans(timestamptz,int)", "jsky_link_orders(uuid)"]) {
    const a = await q1(db, `select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b, has_function_privilege('service_role','public.${f}','execute') c`);
    assert.deepEqual([a.a, a.b, a.c], [false, false, true], f);
  }
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname='jsky_proof_insert'`)).n, 1);
  // 1601 idempoten; rollback 1601 → kembali ke versi 1506 (10 argumen), link_orders hilang
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121601_jsky_parity.sql"), "utf8"));
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname='jsky_proof_insert'`)).n, 1);
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121601_jsky_parity_rollback.sql"), "utf8"));
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname='jsky_link_orders'`)).n, 0);
  assert.equal((await q1(db, `select pg_get_function_identity_arguments(oid) a from pg_proc where proname='jsky_proof_insert'`)).a.split(",").length, 10);
  assert.deepEqual(Object.values(await q1(db, `select has_function_privilege('anon','public.jsky_proof_insert(uuid,uuid,text,int,boolean,text,text,uuid,timestamptz,timestamptz)','execute') a, has_function_privilege('service_role','public.jsky_proof_insert(uuid,uuid,text,int,boolean,text,text,uuid,timestamptz,timestamptz)','execute') c`)), [false, true]);
  // idempoten (apply ulang aman)
  await db.exec(fs.readFileSync(path.join(DIR, "migrations/2026121506_jsky_tahap2.sql"), "utf8"));
  await db.exec(fs.readFileSync(path.join(DIR, "rollback/2026121506_jsky_tahap2_rollback.sql"), "utf8"));
  assert.equal((await q1(db, `select count(*)::int n from pg_proc where proname in ('jsky_refund_lock','jsky_proof_insert','jsky_proof_delete','jsky_proof_orphans')`)).n, 0);
});

test("Parity 16/12: riwayat selesai worker Joki — offset/limit (Muat lagi), cari, reorder_code", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const first = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 1 }] });
  const ids = [first.id];
  for (let i = 0; i < 3; i++) ids.push((await addOrder(t.db, { services: [{ name: "Eden Run", qty: 1 }], reorder: i === 2 ? first.id : null })).id);
  await route();
  for (let i = 0; i < ids.length; i++) await t.db.query(`update public.jsky_orders set queue_status='done', worker_id=$2, completed_at=$3, customer_name=$4 where order_id=$1`, [ids[i], bayu.id, new Date(T0.getTime() + i * 60e3).toISOString(), `Pembeli${i}`]);
  const W_ = A.JOKI_WORKER_ACTIONS;
  const p1 = await W_.my_history(bayu, { limit: 2 }, actorOf(bayu));
  assert.equal(p1.ok, true, p1.message);
  assert.deepEqual([p1.data.total, p1.data.rows.length, p1.data.next_offset, p1.data.rows[0].customer_name], [4, 2, 2, "Pembeli3"]);
  assert.equal(p1.data.rows[0].reorder_code, (await q1(t.db, `select order_code from public.orders where id=$1`, [first.id])).order_code);
  const p2 = await W_.my_history(bayu, { limit: 2, offset: 2 }, actorOf(bayu));
  assert.deepEqual([p2.data.rows.map((r) => r.customer_name), p2.data.next_offset], [["Pembeli1", "Pembeli0"], null]);
  const s = await W_.my_history(bayu, { q: "pembeli2" }, actorOf(bayu));
  assert.deepEqual([s.data.total, s.data.rows[0].customer_name], [1, "Pembeli2"]);
});

// ═══ Mode admin: administrator beraksi atas nama worker Joki (?as=) ═════════
test("mode admin Joki: admin unggah bukti/ubah status atas nama worker; reveal diblokir; non-admin ditolak; audit + upah ke worker", { skip }, async () => {
  const t = await setupAll();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia", { open_cr: false, open_other: false });
  const admin = await addUser(t.db, "owner@skyra.test", "administrator");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await route();
  process.env.GATEWAY_BRIDGE_SECRET = "s3cret-test";
  const call = async (action, params, actorBody) => {
    const bodyStr = JSON.stringify({ action, params, actor: actorBody });
    const id = crypto.randomUUID();
    const ts = new Date().toISOString();
    const digest = crypto.createHash("sha256").update(bodyStr, "utf8").digest("base64");
    const raw = [`Request-Id:${id}`, `Request-Timestamp:${ts}`, `Digest:${digest}`, `Request-Path:${API.WORKER_PATH}`].join("\n");
    const headers = { signature: `HMACSHA256=${crypto.createHmac("sha256", "s3cret-test").update(raw, "utf8").digest("base64")}`, "request-id": id, "request-timestamp": ts };
    const out = [];
    await API.handleJokiWorkerAction({ headers }, null, { readBody: async () => bodyStr, respond: (_r, s, b) => out.push([s, b]) });
    return { status: out[0][0], body: out[0][1] };
  };
  const asAdmin = { user_id: admin, label: "owner@skyra.test", view_as_worker_id: bayu.id };
  const proofs = async () => (await t.db.query(`select worker_id, created_by from public.jsky_proofs where order_id=$1 and deleted_at is null order by id`, [o.id])).rows;
  const saved = { e: process.env.JOKI_ENABLED, s: process.env.JOKI_SHADOW };
  try {
    process.env.JOKI_ENABLED = "true";
    delete process.env.JOKI_SHADOW;
    await clampAssigned();
    const me = await call("me", {}, asAdmin);
    assert.equal(me.status, 200, me.body.message);
    assert.equal(me.body.data.admin_act, true);
    assert.equal((await call("me", {}, { user_id: bayu.user_id })).body.data.admin_act, undefined);

    const up = { order_id: o.id, service: "Eden Run", day: 1 };
    // Non-admin (worker lain) dengan ?as= → ditolak; worker sasaran tidak ada → 404.
    assert.equal((await call("proof_upload_url", up, { user_id: elia.user_id, label: "elia", view_as_worker_id: bayu.id })).status, 403);
    assert.equal((await call("set_status", { status: "holiday" }, { user_id: elia.user_id, view_as_worker_id: bayu.id })).status, 403);
    assert.equal((await call("proof_upload_url", up, { ...asAdmin, view_as_worker_id: uid() })).status, 404);
    // Panel worker LAIN: order bukan milik worker itu → tetap ditolak.
    assert.ok([403, 404].includes((await call("proof_upload_url", up, { ...asAdmin, view_as_worker_id: elia.id })).status));
    assert.equal((await proofs()).length, 0);
    assert.equal((await q1(t.db, `select work_status from public.jsky_workers where id=$1`, [bayu.id])).work_status, "running");

    // Kredensial pembeli: TIDAK pernah lewat mode admin di panel worker (tanpa log akses, tanpa dekripsi).
    const rv = await call("reveal_credentials", { order_id: o.id }, asAdmin);
    assert.equal(rv.status, 403);
    assert.match(rv.body.message, /panel admin/);
    assert.equal(rv.body.data, undefined);
    assert.equal((await q1(t.db, `select count(*)::int n from public.jsky_credential_access where order_id=$1`, [o.id])).n, 0);

    // Unggah bukti atas nama Bayu: URL diterbitkan untuk order Bayu, commit tercatat pada Bayu.
    const u = await call("proof_upload_url", up, asAdmin);
    assert.equal(u.status, 200, u.body.message);
    t.storage.from("joki-proof")._put(u.body.data.path);
    const c = await call("proof_commit", { ...up, path: u.body.data.path }, asAdmin);
    assert.equal(c.status, 200, c.body.message);
    const [p1] = await proofs();
    assert.equal(p1.worker_id, bayu.id); // pekerjaan milik worker
    assert.equal(p1.created_by, admin); // pelaku = admin
    const a = await q1(t.db, `select admin_user_id, admin_label, source, after from public.admin_audit_log where order_id=$1 and action='jsky_proof_upload'`, [o.id]);
    assert.equal(a.admin_user_id, admin);
    assert.equal(a.admin_label, "admin:owner@skyra.test a.n. worker:Bayu");
    assert.equal(a.after.atas_nama_worker, "Bayu");
    assert.equal(a.after.atas_nama_worker_id, bayu.id);
    assert.equal(a.after.oleh_admin, true);
    // Upah: masuk ke Bayu, bukan ke worker lain.
    A._setDeps({});
    const mk = L.monthKeyWib(T0);
    const pd = await A.JOKI_WORKER_ACTIONS.my_payroll_detail(bayu, { month: mk }, actorOf(bayu));
    assert.equal(pd.data.orders.length, 1);
    assert.equal(pd.data.orders[0].order_id, o.id);
    assert.ok(pd.data.summary.delivery > 0);
    const pe = await A.JOKI_WORKER_ACTIONS.my_payroll_detail(elia, { month: mk }, actorOf(elia));
    assert.equal(pe.data.orders.length, 0);

    // Hapus bukti (penanda tetap ada walau after aslinya null), catatan, status kerja, kategori → boleh + diaudit.
    const pid = (await q1(t.db, `select id from public.jsky_proofs where order_id=$1 and deleted_at is null`, [o.id])).id;
    assert.equal((await call("set_note", { order_id: o.id, note: "dibantu admin" }, asAdmin)).status, 200);
    const del = await call("proof_delete", { proof_id: pid }, asAdmin);
    assert.equal(del.status, 200, del.body.message);
    const da = await q1(t.db, `select admin_user_id, after from public.admin_audit_log where order_id=$1 and action='jsky_proof_delete'`, [o.id]);
    assert.equal(da.admin_user_id, admin);
    assert.deepEqual(da.after, { atas_nama_worker: "Bayu", atas_nama_worker_id: bayu.id, oleh_admin: true });
    assert.equal((await call("set_status", { status: "holiday" }, asAdmin)).status, 200);
    assert.equal((await call("set_category_open", { category: "inrush", open: true }, asAdmin)).status, 200);
    const wb = await q1(t.db, `select work_status, open_inrush from public.jsky_workers where id=$1`, [bayu.id]);
    assert.deepEqual([wb.work_status, wb.open_inrush], ["holiday", true]);
    const marked = (await t.db.query(`select action, after from public.admin_audit_log where admin_user_id=$1 and action in ('jsky_worker_note','jsky_work_status','jsky_category_open')`, [admin])).rows;
    assert.deepEqual(marked.map((r) => r.action).sort(), ["jsky_category_open", "jsky_work_status", "jsky_worker_note"]);
    for (const r of marked) assert.equal(r.after.atas_nama_worker, "Bayu", r.action);

    // Worker resigning / nonaktif: hanya lihat untuk semua (admin juga).
    for (const s of ["resigning", "disabled"]) {
      await t.db.query(`update public.jsky_workers set status=$2 where id=$1`, [bayu.id, s]);
      const r = await call("set_note", { order_id: o.id, note: "x" }, asAdmin);
      assert.equal(r.status, 403, s);
      assert.match(r.body.message, /hanya bisa dilihat/);
      const m = await call("me", {}, asAdmin);
      assert.equal(m.status, 200);
      assert.equal(m.body.data.admin_act, false);
    }
    await t.db.query(`update public.jsky_workers set status='active' where id=$1`, [bayu.id]);
    // Mode bayangan: tulis ditolak untuk admin juga.
    process.env.JOKI_SHADOW = "true";
    const sh = await call("set_note", { order_id: o.id, note: "y" }, asAdmin);
    assert.equal(sh.status, 403);
    assert.equal(sh.body.shadow, true);
    assert.equal((await q1(t.db, `select worker_note from public.jsky_orders where order_id=$1`, [o.id])).worker_note, "dibantu admin");
  } finally {
    process.env.JOKI_ENABLED = saved.e ?? "";
    if (saved.s === undefined) delete process.env.JOKI_SHADOW;
    else process.env.JOKI_SHADOW = saved.s;
  }
});

// ═══ 21/12/2026: beberapa foto untuk SATU slot hari (jsky_proof_extras, migrasi 2026122101) ═══
const EXTRAS_MIG = path.join(DIR, "migrations/2026122101_jsky_proof_extras.sql");
const EXTRAS_RB = path.join(DIR, "rollback/2026122101_jsky_proof_extras_rollback.sql");
const skipExtras = skip || (fs.existsSync(EXTRAS_MIG) ? false : `migrasi 2026122101 tidak ada di ${DIR}`);
async function setupExtras() {
  const t = await setupAll();
  await t.db.exec(fs.readFileSync(EXTRAS_MIG, "utf8"));
  A._setDeps({}); // buang cache "tabel foto tambahan belum ada"
  await setReset(t, 15);
  return t;
}
async function addExtra(t, w, o, proofId) {
  await clampAssigned();
  const u = await A.JOKI_WORKER_ACTIONS.proof_extra_upload_url(w, { order_id: o, proof_id: proofId }, actorOf(w));
  if (!u.ok) return u;
  t.storage.from("joki-proof")._put(u.data.path);
  const c = await A.JOKI_WORKER_ACTIONS.proof_extra_commit(w, { order_id: o, proof_id: proofId, path: u.data.path }, actorOf(w));
  return { ...c, path: u.data.path };
}

test("Foto tambahan: slot tetap dihitung SEKALI (progres, batas hari, upah, auto-selesai tidak berubah); boleh untuk slot hari sebelumnya; batas per slot", { skip: skipExtras }, async () => {
  const t = await setupExtras();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 2 }] });
  await route();
  const j0 = await q1(t.db, `select worker_cost_snap::int snap from public.jsky_orders where order_id=$1`, [o.id]);
  const c1 = await upload(t, bayu, o.id, "Eden Run", 1);
  assert.equal(c1.ok, true, c1.message);
  const before = (await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  assert.deepEqual([before.order.slots.done, before.order.slots.required, before.order.payroll_earned], [1, 2, Math.round(j0.snap / 2)]);
  assert.equal(before.proofs[0].can_add_extra, true);
  assert.deepEqual(before.proofs[0].extras, []);

  // hari Sky berikutnya: tambah 2 foto ke slot hari 1 (kemarin) — itu tujuan fiturnya
  t.setNow(T0.getTime() + 864e5);
  const e1 = await addExtra(t, bayu, o.id, c1.data.proof_id);
  assert.equal(e1.ok, true, e1.message);
  assert.equal(e1.data.completed, undefined);
  const e2 = await addExtra(t, bayu, o.id, c1.data.proof_id);
  assert.equal(e2.ok, true, e2.message);
  assert.equal(L.proofPathValid(e1.path, o.id, "Eden Run", 1, false), true); // aturan path sama dengan foto utama
  const after = (await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  // slot, progres, batas hari, upah berjalan: TIDAK berubah
  assert.deepEqual([after.order.slots.done, after.order.slots.required, after.order.payroll_earned, after.order.upload_cap], [1, 2, Math.round(j0.snap / 2), 2]);
  assert.equal(after.order.slots.services[0].uploaded, 1);
  assert.equal(after.proofs.length, 1);
  assert.equal(after.proofs[0].extras.length, 2);
  assert.match(after.proofs[0].extras[0].url, /^https:\/\/storage\.test\/sign\//);
  assert.deepEqual(after.proofs[0].extras.map((x) => x.can_delete), [true, true]);
  assert.equal(after.proofs[0].can_delete, false); // foto utama kemarin: lewat reset
  assert.equal((await q1(t.db, `select count(*)::int n from public.jsky_proofs where order_id=$1 and deleted_at is null`, [o.id])).n, 1);
  assert.equal((await q1(t.db, `select queue_status from public.jsky_orders where order_id=$1`, [o.id])).queue_status, "running");
  // antrean worker: foto tambahan bukan "sudah upload hari ini"
  const qv = (await A.JOKI_WORKER_ACTIONS.my_queue(bayu, {}, actorOf(bayu))).data.orders[0];
  assert.deepEqual([qv.uploaded_today, qv.due_today], [0, true]);
  // admin & pembeli melihat semua foto slot
  const adm = (await A.JOKI_ADMIN_ACTIONS.jsky_order_detail({ order_id: o.id }, adminActor)).data;
  assert.equal(adm.proofs[0].extras.length, 2);
  assert.equal("can_add_extra" in adm.proofs[0], false);
  const buyer = (await A.JOKI_BUYER_ACTIONS.buyer_view({ order_id: o.id, verified: true }, { user_id: null })).data;
  assert.equal(buyer.timeline[0].extras.length, 2);
  assert.deepEqual([buyer.progress.done, buyer.progress.required], [1, 2]);
  assert.equal((await A.JOKI_BUYER_ACTIONS.buyer_view({ order_id: o.id, verified: false }, { user_id: null })).data.timeline, undefined);
  // audit
  assert.equal((await q1(t.db, `select count(*)::int n from public.admin_audit_log where action='jsky_proof_extra_upload' and order_id=$1`, [o.id])).n, 2);

  // batas per slot
  for (let i = 2; i < L.JOKI_EXTRA_PHOTOS_MAX; i++) assert.equal((await addExtra(t, bayu, o.id, c1.data.proof_id)).ok, true, `#${i}`);
  const over = await addExtra(t, bayu, o.id, c1.data.proof_id);
  assert.deepEqual([over.ok, over.status], [false, 409]);
  assert.match(over.message, /Maksimal 5 foto tambahan/);
  // RPC sendiri juga menolak (balapan dua upload)
  const raw = await t.client.rpc("jsky_proof_extra_insert", { p_proof: c1.data.proof_id, p_worker: bayu.id, p_path: `${o.id}/eden-run/1-${uid()}.jpg`, p_notes: null, p_by: null, p_uploaded_at: null, p_max: 5 });
  assert.equal(raw.data.code, "extra_limit");
  const d = (await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  assert.equal(d.proofs[0].can_add_extra, false);

  // slot terakhir tetap menyelesaikan order seperti biasa; setelah selesai foto tambahan ditolak
  const c2 = await upload(t, bayu, o.id, "Eden Run", 2);
  assert.equal(c2.data.completed, true);
  const late = await A.JOKI_WORKER_ACTIONS.proof_extra_upload_url(bayu, { order_id: o.id, proof_id: c2.data.proof_id }, actorOf(bayu));
  assert.equal(late.ok, false);
  assert.match(late.message, /sudah selesai/);
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_extra_delete(bayu, { extra_id: e1.data.extra_id }, actorOf(bayu))).ok, false);
  // payroll akhir = upah penuh order, tidak terpengaruh 5 foto tambahan
  const pay = (await A.JOKI_WORKER_ACTIONS.my_payroll(bayu, {}, actorOf(bayu))).data.months;
  assert.equal(pay.reduce((a, m) => a + (Number(m.delivery ?? m.total) || 0), 0) > 0, true);
});

test("Foto tambahan: guard — slot kosong / milik worker lain / order bukan miliknya / refund / path salah / file belum ada / worker nonaktif", { skip: skipExtras }, async () => {
  const t = await setupExtras();
  const bayu = await addWorker(t.db, "Bayu");
  const elia = await addWorker(t.db, "Elia");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const holderId = (await q1(t.db, `select worker_id from public.jsky_orders where order_id=$1`, [o.id])).worker_id;
  const [holder, other] = holderId === bayu.id ? [bayu, elia] : [elia, bayu];
  const W_ = A.JOKI_WORKER_ACTIONS;
  const c = await upload(t, holder, o.id, "Eden Run", 1);
  assert.equal(c.ok, true, c.message);
  // worker lain: order "tidak ditemukan" (tidak bocor)
  assert.equal((await W_.proof_extra_upload_url(other, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(other))).status, 404);
  // slot tidak ada / bukan order ini
  assert.equal((await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: 999999 }, actorOf(holder))).status, 404);
  assert.equal((await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: "x" }, actorOf(holder))).status, 400);
  // path harus cocok order/layanan/hari slot; file harus sudah ada
  const u = await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder));
  assert.match((await W_.proof_extra_commit(holder, { order_id: o.id, proof_id: c.data.proof_id, path: u.data.path }, actorOf(holder))).message, /belum terunggah/);
  assert.match((await W_.proof_extra_commit(holder, { order_id: o.id, proof_id: c.data.proof_id, path: u.data.path.replace("/1-", "/2-") }, actorOf(holder))).message, /Path foto tidak valid/);
  // split: pemegang baru TIDAK bisa menambah foto ke slot worker lama; worker lama sudah tidak memegang
  await t.db.query(`update public.jsky_orders set split_worker_id=$2 where order_id=$1`, [o.id, other.id]);
  const sp = await W_.proof_extra_upload_url(other, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(other));
  assert.deepEqual([sp.ok, sp.status], [false, 403]);
  assert.match(sp.message, /worker lain/);
  assert.equal((await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder))).status, 404);
  const rawOwner = await t.client.rpc("jsky_proof_extra_insert", { p_proof: c.data.proof_id, p_worker: other.id, p_path: `${o.id}/eden-run/1-${uid()}.jpg`, p_notes: null, p_by: null });
  assert.equal(rawOwner.data.code, "not_owner");
  const rawHolder = await t.client.rpc("jsky_proof_extra_insert", { p_proof: c.data.proof_id, p_worker: holder.id, p_path: `${o.id}/eden-run/1-${uid()}.jpg`, p_notes: null, p_by: null });
  assert.equal(rawHolder.data.code, "not_holder");
  await t.db.query(`update public.jsky_orders set split_worker_id=null where order_id=$1`, [o.id]);
  // refund terjadi DI SELA cek JS dan insert → RPC menolak, file dibuang
  const u2 = await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder));
  t.storage.from("joki-proof")._put(u2.data.path);
  hookRpc(t, "jsky_proof_extra_insert", async () => {
    await t.db.query(`update public.jsky_orders set complaint='refund' where order_id=$1`, [o.id]);
  });
  const rf = await W_.proof_extra_commit(holder, { order_id: o.id, proof_id: c.data.proof_id, path: u2.data.path }, actorOf(holder));
  assert.match(rf.message, /di-refund/);
  assert.equal(t.storage.from("joki-proof")._has(u2.data.path), false);
  assert.equal((await q1(t.db, `select count(*)::int n from public.jsky_proof_extras`)).n, 0);
  A._setDeps({ db: t.client });
  await t.db.query(`update public.jsky_orders set complaint=null where order_id=$1`, [o.id]);
  // worker nonaktif
  assert.equal((await W_.proof_extra_upload_url({ ...holder, status: "disabled" }, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder))).status, 403);
  // batas URL unggah berlaku juga untuk foto tambahan (jatah yang sama)
  A._resetUploadLimit();
  for (let i = 0; i < A.UPLOAD_URL_LIMIT.max; i++) assert.equal((await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder))).ok, true, `#${i}`);
  assert.equal((await W_.proof_extra_upload_url(holder, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(holder))).status, 429);
  A._resetUploadLimit();
  // tabel/RLS: tanpa akses anon/authenticated, fungsi hanya service_role
  assert.equal((await q1(t.db, `select relrowsecurity r from pg_class where relname='jsky_proof_extras'`)).r, true);
  assert.equal((await q1(t.db, `select count(*)::int n from pg_policies where tablename='jsky_proof_extras'`)).n, 0);
  assert.equal((await q1(t.db, `select (has_table_privilege('anon','public.jsky_proof_extras','select,insert,update,delete') or has_table_privilege('authenticated','public.jsky_proof_extras','select,insert,update,delete')) x`)).x, false);
  for (const f of ["jsky_proof_extra_insert(bigint,uuid,text,text,uuid,timestamptz,int)", "jsky_proof_extra_delete(bigint,uuid,timestamptz,timestamptz,boolean)", "jsky_proof_delete(bigint,uuid,timestamptz,timestamptz)", "jsky_proof_delete_admin(bigint,timestamptz)", "jsky_proof_orphans(timestamptz,int)"]) {
    const a = await q1(t.db, `select has_function_privilege('anon','public.${f}','execute') a, has_function_privilege('authenticated','public.${f}','execute') b, has_function_privilege('service_role','public.${f}','execute') c`);
    assert.deepEqual([a.a, a.b, a.c], [false, false, true], f);
  }
});

test("Foto tambahan: hapus (worker sebelum reset / admin dengan alasan + audit); hapus foto UTAMA menaikkan foto tambahan tertua — slot tetap terisi", { skip: skipExtras }, async () => {
  const t = await setupExtras();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const W_ = A.JOKI_WORKER_ACTIONS;
  const ADM = A.JOKI_ADMIN_ACTIONS;
  const has = (p) => t.storage.from("joki-proof")._has(p);
  const c = await upload(t, bayu, o.id, "Eden Run", 1);
  const e1 = await addExtra(t, bayu, o.id, c.data.proof_id);
  const e2 = await addExtra(t, bayu, o.id, c.data.proof_id);
  assert.equal(e2.ok, true, e2.message);
  // worker hapus foto tambahan sendiri (hari yang sama) → file hilang, slot tetap
  const d1 = await W_.proof_extra_delete(bayu, { extra_id: e2.data.extra_id }, actorOf(bayu));
  assert.equal(d1.ok, true, d1.message);
  assert.equal(has(e2.path), false);
  assert.equal((await W_.proof_extra_delete(bayu, { extra_id: e2.data.extra_id }, actorOf(bayu))).status, 404);
  // worker hapus foto UTAMA yang punya foto tambahan → foto tambahan naik, baris slot tidak berubah
  const row0 = await q1(t.db, `select id, day, worker_id, uploaded_at, storage_path from public.jsky_proofs where id=$1`, [c.data.proof_id]);
  const dm = await W_.proof_delete(bayu, { proof_id: c.data.proof_id }, actorOf(bayu));
  assert.equal(dm.ok, true, dm.message);
  assert.equal(dm.data.promoted, true);
  assert.match(dm.message, /slot tetap terisi/);
  const row1 = await q1(t.db, `select id, day, worker_id, uploaded_at, storage_path, deleted_at from public.jsky_proofs where id=$1`, [c.data.proof_id]);
  assert.deepEqual([row1.id, row1.day, row1.worker_id, row1.uploaded_at.toISOString(), row1.deleted_at], [row0.id, row0.day, row0.worker_id, row0.uploaded_at.toISOString(), null]);
  assert.equal(row1.storage_path, e1.path);
  assert.deepEqual([has(c.path), has(e1.path)], [false, true]);
  const ex1 = await q1(t.db, `select deleted_at, promoted_at from public.jsky_proof_extras where id=$1`, [e1.data.extra_id]);
  assert.ok(ex1.deleted_at && ex1.promoted_at);
  let det = (await W_.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  assert.deepEqual([det.order.slots.done, det.proofs.length, det.proofs[0].extras.length], [1, 1, 0]);
  assert.match(det.proofs[0].url, new RegExp(e1.path.split("/").pop()));
  // tanpa foto tambahan → perilaku lama: slot kosong lagi
  const dm2 = await W_.proof_delete(bayu, { proof_id: c.data.proof_id }, actorOf(bayu));
  assert.deepEqual([dm2.ok, dm2.data.promoted, dm2.message], [true, false, "Slot dihapus."]);
  assert.equal(has(e1.path), false);
  det = (await W_.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  assert.deepEqual([det.order.slots.done, det.proofs.length], [0, 0]);

  // lewat reset: worker tidak bisa hapus foto tambahan lama; yang baru diunggah hari ini bisa
  const c2 = await upload(t, bayu, o.id, "Eden Run", 1);
  const x1 = await addExtra(t, bayu, o.id, c2.data.proof_id);
  t.setNow(T0.getTime() + 2 * 864e5);
  assert.match((await W_.proof_extra_delete(bayu, { extra_id: x1.data.extra_id }, actorOf(bayu))).message, /lewat reset/);
  const lateRpc = await t.client.rpc("jsky_proof_extra_delete", { p_id: x1.data.extra_id, p_worker: bayu.id, p_since: new Date(T0.getTime() + 864e5).toISOString(), p_at: null, p_admin: false });
  assert.equal(lateRpc.data.code, "too_late");
  const x2 = await addExtra(t, bayu, o.id, c2.data.proof_id);
  assert.equal(x2.ok, true, x2.message);
  // tanpa p_admin, p_worker kosong tidak pernah lolos
  assert.equal((await t.client.rpc("jsky_proof_extra_delete", { p_id: x2.data.extra_id, p_worker: null, p_since: null })).data.code, "not_owner");
  // admin: alasan wajib, audit, kapan saja selama order berjalan
  assert.equal((await ADM.jsky_proof_delete_admin({ extra_id: x1.data.extra_id, order_id: o.id }, adminActor)).status, 400);
  const ad = await ADM.jsky_proof_delete_admin({ extra_id: x1.data.extra_id, order_id: o.id, reason: "foto salah akun" }, adminActor);
  assert.equal(ad.ok, true, ad.message);
  assert.match(ad.message, /Slot tetap terisi/);
  assert.equal(has(x1.path), false);
  const au = await q1(t.db, `select before, after from public.admin_audit_log where action='jsky_proof_extra_delete_admin' order by id desc limit 1`);
  assert.deepEqual([au.before.extra_id, au.before.worker, au.after.reason], [x1.data.extra_id, "Bayu", "foto salah akun"]);
  assert.equal((await ADM.jsky_proof_delete_admin({ extra_id: x1.data.extra_id, reason: "lagi" }, adminActor)).status, 404);
  // admin hapus foto UTAMA (sudah lewat reset) yang punya foto tambahan → naik, slot tetap
  const am = await ADM.jsky_proof_delete_admin({ proof_id: c2.data.proof_id, order_id: o.id, reason: "foto utama salah" }, adminActor);
  assert.equal(am.ok, true, am.message);
  assert.equal(am.data.promoted, true);
  const row2 = await q1(t.db, `select storage_path, deleted_at from public.jsky_proofs where id=$1`, [c2.data.proof_id]);
  assert.deepEqual([row2.storage_path, row2.deleted_at], [x2.path, null]);
  assert.deepEqual([has(c2.path), has(x2.path)], [false, true]);
  const au2 = await q1(t.db, `select after from public.admin_audit_log where action='jsky_proof_delete_admin' order by id desc limit 1`);
  assert.deepEqual([au2.after.slot_kept, au2.after.reason], [true, "foto utama salah"]);
  // order selesai → admin pun tidak bisa menghapus foto tambahan
  const x3 = await addExtra(t, bayu, o.id, c2.data.proof_id);
  await t.db.query(`update public.jsky_orders set queue_status='done' where order_id=$1`, [o.id]);
  assert.match((await ADM.jsky_proof_delete_admin({ extra_id: x3.data.extra_id, reason: "salah" }, adminActor)).message, /sudah selesai/);
  assert.equal(has(x3.path), true);
});

test("Foto tambahan: GC file yatim tidak membuang foto tambahan aktif; backup ikut; VPS tetap jalan TANPA migrasi; rollback bersih", { skip: skipExtras }, async () => {
  const t = await setupExtras();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const c = await upload(t, bayu, o.id, "Eden Run", 1);
  const live = await addExtra(t, bayu, o.id, c.data.proof_id);
  const gone = await addExtra(t, bayu, o.id, c.data.proof_id);
  await t.db.query(`update public.jsky_proof_extras set deleted_at=now() where id=$1`, [gone.data.extra_id]); // baris dihapus, file tertinggal
  await t.db.exec(`create schema if not exists storage; create table if not exists storage.objects (bucket_id text, name text, created_at timestamptz)`);
  const old = new Date(T0.getTime() - 5 * 3600_000).toISOString();
  for (const p of [c.path, live.path, gone.path]) await t.db.query(`insert into storage.objects (bucket_id, name, created_at) values ('joki-proof',$1,$2)`, [p, old]);
  const g = await A.gcOrphanProofs();
  assert.equal(g.data.removed, 1, g.message);
  const has = (p) => t.storage.from("joki-proof")._has(p);
  assert.deepEqual([has(c.path), has(live.path), has(gone.path)], [true, true, false]);
  // cek ulang JS: RPC (mis. versi lama) mengembalikan path foto tambahan aktif → tetap tidak dihapus
  const base = pgSupabase(t.db, { storage: t.storage });
  A._setDeps({ db: { ...base, rpc: async (fn, a) => (fn === "jsky_proof_orphans" ? { data: [live.path], error: null } : base.rpc(fn, a)) } });
  assert.equal((await A.gcOrphanProofs()).data.removed, 0);
  assert.equal(has(live.path), true);
  A._setDeps({ db: t.client });
  // backup harian memuat tabel foto tambahan
  const B = await import("../src/joki/backup.js");
  assert.ok(B.JOKI_BACKUP_TABLES.some((x) => x[0] === "jsky_proof_extras" && x[3] === true));

  // rollback: fungsi & tabel hilang, fungsi lama kembali; bisa di-apply ulang
  await t.db.exec(`drop table storage.objects`);
  await t.db.exec(fs.readFileSync(EXTRAS_RB, "utf8"));
  assert.equal((await q1(t.db, `select to_regclass('public.jsky_proof_extras') r`)).r, null);
  assert.equal((await q1(t.db, `select count(*)::int n from pg_proc where proname in ('jsky_proof_extra_insert','jsky_proof_extra_delete','jsky_proof_delete_admin')`)).n, 0);
  assert.equal((await q1(t.db, `select count(*)::int n from pg_proc where proname in ('jsky_proof_delete','jsky_proof_orphans')`)).n, 2);
  // VPS baru + DB tanpa migrasi (urutan deploy terbalik): semua alur lama tetap jalan
  A._setDeps({});
  const det = (await A.JOKI_WORKER_ACTIONS.order_detail(bayu, { order_id: o.id }, actorOf(bayu))).data;
  assert.deepEqual([det.proofs.length, det.proofs[0].extras.length, det.proofs[0].can_add_extra], [1, 0, false]);
  const off = await A.JOKI_WORKER_ACTIONS.proof_extra_upload_url(bayu, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(bayu));
  assert.deepEqual([off.ok, off.status], [false, 503]);
  assert.match(off.message, /belum aktif/);
  assert.equal((await A.JOKI_WORKER_ACTIONS.proof_extra_delete(bayu, { extra_id: 1 }, actorOf(bayu))).status, 503);
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_proof_delete_admin({ extra_id: 1, reason: "tes hapus" }, adminActor)).status, 503);
  const c2 = await upload(t, bayu, o.id, "Eden Run", 2);
  assert.equal(c2.ok, false); // batas hari berjalan tetap (hari ke-1 → 1 slot)
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_order_detail({ order_id: o.id }, adminActor)).data.proofs.length, 1);
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_proof_delete_admin({ proof_id: c.data.proof_id, reason: "alur lama" }, adminActor)).ok, true); // jatuh ke alur lama
  assert.equal((await A.gcOrphanProofs()).data.removed, 0);
  const r = await (await import("../src/joki/backup.js")).backupJoki({ db: t.client, env: { JOKI_BACKUP_DIR: fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "jb-")) } });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.message, /proof_extras/);
  await t.db.exec(fs.readFileSync(EXTRAS_MIG, "utf8"));
  await t.db.exec(fs.readFileSync(EXTRAS_MIG, "utf8")); // idempoten
  A._setDeps({});
  const r2 = await (await import("../src/joki/backup.js")).backupJoki({ db: t.client, env: { JOKI_BACKUP_DIR: fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "jb-")) } });
  assert.match(r2.message, /proof_extras=0/);
});

// QC 21/12: path foto yang SUDAH dipakai (foto utama / foto tambahan lain) tidak boleh bisa
// didaftarkan sebagai foto tambahan — kalau bisa, menghapus "foto tambahan" itu membuang file
// foto utama: slot terisi & dibayar tanpa foto, dan batas waktu hapus terlewati.
test("QC foto tambahan: path foto utama / path lama ditolak, file sah tidak pernah terhapus (lewat reset, promote hari sama, replay)", { skip: skipExtras }, async () => {
  const t = await setupExtras();
  const bayu = await addWorker(t.db, "Bayu");
  const o = await addOrder(t.db, { services: [{ name: "Eden Run", qty: 3 }] });
  await route();
  const W_ = A.JOKI_WORKER_ACTIONS;
  const has = (p) => t.storage.from("joki-proof")._has(p);
  const nExtras = async () => (await q1(t.db, `select count(*)::int n from public.jsky_proof_extras`)).n;
  const c = await upload(t, bayu, o.id, "Eden Run", 1);
  assert.equal(c.ok, true, c.message);
  const commitX = (path) => W_.proof_extra_commit(bayu, { order_id: o.id, proof_id: c.data.proof_id, path }, actorOf(bayu));

  // (b) hari yang sama: daftarkan path FOTO UTAMA sebagai foto tambahan lalu hapus foto utama (promote)
  const same = await commitX(c.path);
  assert.deepEqual([same.ok, same.status], [false, 400]); // bukan path yang dikeluarkan server
  assert.deepEqual([has(c.path), await nExtras()], [true, 0]);
  // … juga bila penyerang lebih dulu meminta URL (path terbitan ≠ path foto utama)
  const u = await W_.proof_extra_upload_url(bayu, { order_id: o.id, proof_id: c.data.proof_id }, actorOf(bayu));
  assert.notEqual(u.data.path, c.path);
  assert.equal((await commitX(c.path)).ok, false);
  // RPC sendiri menolak path foto utama (pertahanan kedua, tanpa JS)
  const rpcX = (path) => t.client.rpc("jsky_proof_extra_insert", { p_proof: c.data.proof_id, p_worker: bayu.id, p_path: path, p_notes: null, p_by: null });
  assert.equal((await rpcX(c.path)).data.code, "path_used");
  assert.equal((await rpcX("")).data.code, "path_used");
  const del = await W_.proof_delete(bayu, { proof_id: c.data.proof_id }, actorOf(bayu));
  assert.deepEqual([del.ok, del.data.promoted], [true, false]); // tidak ada "foto tambahan" palsu → slot kosong biasa
  assert.equal(has(c.path), false);

  // (c) replay: path foto tambahan yang sudah tercatat dikirim lagi → ditolak, file TETAP ada
  const c2 = await upload(t, bayu, o.id, "Eden Run", 1);
  const commit2 = (path) => W_.proof_extra_commit(bayu, { order_id: o.id, proof_id: c2.data.proof_id, path }, actorOf(bayu));
  const e1 = await addExtra(t, bayu, o.id, c2.data.proof_id);
  assert.equal(e1.ok, true, e1.message);
  const replay = await commit2(e1.path);
  assert.equal(replay.ok, false);
  assert.deepEqual([has(e1.path), await nExtras()], [true, 1]);
  assert.equal((await t.client.rpc("jsky_proof_extra_insert", { p_proof: c2.data.proof_id, p_worker: bayu.id, p_path: e1.path, p_notes: null, p_by: null })).data.code, "path_used");
  assert.equal(has(e1.path), true);
  // path terbitan untuk slot/worker lain tidak berlaku; path terbitan hanya sekali pakai
  const u2 = await W_.proof_extra_upload_url(bayu, { order_id: o.id, proof_id: c2.data.proof_id }, actorOf(bayu));
  t.storage.from("joki-proof")._put(u2.data.path);
  assert.equal((await commit2(u2.data.path)).ok, true);
  assert.equal((await commit2(u2.data.path)).ok, false);
  assert.equal(has(u2.data.path), true);
  // path foto tambahan yang sudah DIHAPUS juga tidak bisa dicatat ulang
  assert.equal((await W_.proof_extra_delete(bayu, { extra_id: e1.data.extra_id }, actorOf(bayu))).ok, true);
  assert.equal((await t.client.rpc("jsky_proof_extra_insert", { p_proof: c2.data.proof_id, p_worker: bayu.id, p_path: e1.path, p_notes: null, p_by: null })).data.code, "path_used");

  // (a) lewat reset: foto utama kemarin tidak bisa dihapus worker; mendaftarkan path-nya sebagai
  // foto tambahan hari ini (lalu menghapusnya) dulu = jalan pintas. Sekarang ditolak di semua lapis.
  t.setNow(T0.getTime() + 864e5);
  assert.match((await W_.proof_delete(bayu, { proof_id: c2.data.proof_id }, actorOf(bayu))).message, /lewat reset/);
  const mainPath = (await q1(t.db, `select storage_path from public.jsky_proofs where id=$1`, [c2.data.proof_id])).storage_path;
  await W_.proof_extra_upload_url(bayu, { order_id: o.id, proof_id: c2.data.proof_id }, actorOf(bayu));
  const late = await commit2(mainPath);
  assert.equal(late.ok, false);
  assert.equal((await t.client.rpc("jsky_proof_extra_insert", { p_proof: c2.data.proof_id, p_worker: bayu.id, p_path: mainPath, p_notes: null, p_by: null })).data.code, "path_used");
  assert.equal(has(mainPath), true);
  // Pertahanan terakhir: andai baris kembar SUDAH ada (data lama / bug lain), menghapusnya tidak membuang file yang masih dipakai foto utama
  await t.db.exec(`drop index public.jsky_proof_extras_path`);
  const rogue = (await q1(t.db, `insert into public.jsky_proof_extras (proof_id, order_id, worker_id, storage_path, uploaded_at) values ($1,$2,$3,$4,$5) returning id`, [c2.data.proof_id, o.id, bayu.id, mainPath, new Date(T0.getTime() + 864e5).toISOString()])).id;
  assert.equal((await W_.proof_extra_delete(bayu, { extra_id: rogue }, actorOf(bayu))).ok, true);
  assert.equal(has(mainPath), true);
  const rogue2 = (await q1(t.db, `insert into public.jsky_proof_extras (proof_id, order_id, worker_id, storage_path) values ($1,$2,$3,$4) returning id`, [c2.data.proof_id, o.id, bayu.id, mainPath])).id;
  assert.equal((await A.JOKI_ADMIN_ACTIONS.jsky_proof_delete_admin({ extra_id: rogue2, reason: "baris kembar" }, adminActor)).ok, true);
  assert.equal(has(mainPath), true);

  // Foto UTAMA: lubang yang sama (file dihapus saat RPC menolak 'duplicate') ditutup dengan cara yang sama
  const o2 = await addOrder(t.db, { services: [{ name: "Shard Run", qty: 2 }], contact: "081200000077" });
  await route();
  const holder = (await q1(t.db, `select w.* from public.jsky_orders j join public.jsky_workers w on w.id = j.worker_id where j.order_id=$1`, [o2.id]));
  const m1 = await upload(t, holder, o2.id, "Shard Run", 1);
  assert.equal(m1.ok, true, m1.message);
  // permintaan kembar yang lolos cek JS (balapan): RPC menjawab duplicate → file sah TIDAK dihapus
  t.setNow(T0.getTime() + 2 * 864e5); // hari Sky berikutnya → slot hari 2 boleh
  const u3 = await getUrl(t, holder, o2.id, "Shard Run", 2);
  const dupPath = m1.path.replace("/1-", "/2-");
  t.storage.from("joki-proof")._put(dupPath);
  await t.db.query(`insert into public.jsky_proofs (order_id, worker_id, service, day, storage_path, source) values ($1,$2,'Shard Run',2,$3,'live')`, [o2.id, holder.id, dupPath]);
  await t.db.query(`update public.jsky_proofs set deleted_at = now() where storage_path = $1`, [dupPath]); // slot 2 kosong lagi, path pernah dipakai
  const reuse = await A.JOKI_WORKER_ACTIONS.proof_commit(holder, { order_id: o2.id, service: "Shard Run", day: 2, path: dupPath }, actorOf(holder));
  assert.deepEqual([reuse.ok, reuse.status], [false, 409]);
  assert.match(reuse.message, /sudah tercatat/);
  // trigger DB: insert foto utama dengan path yang sudah dirujuk → 'duplicate' dari jsky_proof_insert
  const raw = await t.client.rpc("jsky_proof_insert", { p_order: o2.id, p_worker: holder.id, p_service: "Shard Run", p_day: 2, p_is_bonus: false, p_path: m1.path, p_notes: null, p_by: null, p_day_start: null, p_uploaded_at: null, p_max_slots: null });
  assert.equal(raw.data.code, "duplicate");
  assert.equal(has(m1.path), true);
  assert.equal(u3.ok, true);
});

test("Foto tambahan hanya aksi panel worker & admin: daftar aksi, mode bayangan menolak tulis", () => {
  for (const a of ["proof_extra_upload_url", "proof_extra_commit", "proof_extra_delete"]) {
    assert.equal(typeof A.JOKI_WORKER_ACTIONS[a], "function", a);
    assert.equal(A.JOKI_WORKER_READ_ACTIONS.has(a), false, a);
    assert.equal(API.shadowRefusesWorker(a, A.JOKI_WORKER_READ_ACTIONS, true), true, a);
  }
  assert.equal(L.JOKI_EXTRA_PHOTOS_MAX, 5);
  assert.equal(A.isMissingTable({ code: "PGRST205", message: "Could not find the table 'public.jsky_proof_extras' in the schema cache" }), true);
  assert.equal(A.isMissingTable({ code: "42P01", message: 'relation "public.jsky_proof_extras" does not exist' }), true);
  assert.equal(A.isMissingTable({ message: "permission denied" }), false);
});
