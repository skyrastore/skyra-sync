// ═══════════════════════════════════════════════════════════
// Keranjang (cart) — beberapa produk dari SATU game, SATU pembayaran (owner 19/12/2026).
//
// Tiap baris keranjang tetap satu baris orders (ORDER WEB, modal/laba, gifter, invoice
// supplier, status & refund per item tidak berubah), diikat kolom:
//   cart_id (= id baris pertama) · cart_index (1..n) · cart_size · cart_code (= order_code
//   baris pertama) · cart_total_idr (nominal yang ditagih untuk SELURUH keranjang).
// Migrasi web 2026121910_cart_checkout.sql. Status PEMBAYARAN semua baris keranjang selalu
// berubah serempak di DB (trigger orders_cart_cascade): menandai satu baris paid / expired /
// cancelled (sebelum bayar) = seluruh keranjang, dalam satu transaksi. Modul ini hanya
// mengurus efek samping yang dihitung SEKALI per keranjang (voucher, fee QRIS, email,
// pencocokan nominal QRIS).
//
// Tanpa import supabase.js (klien DB selalu dioper pemanggil) supaya bisa dipakai modul
// yang klien DB-nya disuntik (gopay-notify.js, email-outbox.js) dan mudah diuji.
// ═══════════════════════════════════════════════════════════

export const isCartOrder = (o) => !!(o && o.cart_id);

// Kunci reservasi voucher & potongan saldo: keranjang memakai cart_id (= id baris pertama),
// order tunggal memakai id-nya sendiri.
export const voucherClaimKey = (o) => (o && (o.cart_id || o.id)) || null;

// Order ini membawa reservasi voucher yang dihitung? Order tunggal: diskon > 0 (voucher
// VIP lama berdiskon 0 tidak pernah direservasi). Baris keranjang: voucher_code hanya diisi
// bila keranjangnya memang memakai voucher; bagian diskon satu baris bisa saja 0.
export const hasVoucherClaim = (o) => !!(o && o.voucher_code && (Number(o.voucher_discount_idr || 0) > 0 || o.cart_id));

// Bagi total ke beberapa bagian sesuai bobot (largest remainder) — algoritma yang sama
// dengan manual-order.js splitByWeight dan web lib/cart.ts.
export function splitByWeight(total, weights, decimals = 0) {
  const f = 10 ** decimals;
  const t = Math.round(Number(total) * f);
  const w = weights.map((x) => Math.max(0, Number(x) || 0));
  const sum = w.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) throw new Error("splitByWeight: bobot kosong");
  const raw = w.map((x) => (t * x) / sum);
  const out = raw.map((x) => Math.floor(x));
  let left = t - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k][1]] += 1;
  return out.map((x) => x / f);
}

// Fee yang dipotong dari SATU pembayaran keranjang (dihitung sekali dari total keranjang
// oleh feeOfTotal), dibagi ke tiap baris sesuai total barisnya. Return Map(id baris → fee).
// rows = SEMUA baris keranjang. Jumlah bagian = fee keranjang, tepat.
export function cartFeeShares(rows, feeOfTotal) {
  const list = (rows || []).slice().sort((a, b) => (Number(a.cart_index) || 0) - (Number(b.cart_index) || 0));
  const out = new Map();
  if (!list.length) return out;
  const totals = list.map((r) => Math.round(Number(r.total_idr) || 0));
  const cartTotal = totals.reduce((a, b) => a + b, 0);
  const fee = Math.max(0, Math.round(Number(feeOfTotal(cartTotal)) || 0));
  const shares = fee > 0 && cartTotal > 0 ? splitByWeight(fee, totals) : totals.map(() => 0);
  list.forEach((r, i) => out.set(r.id, shares[i]));
  return out;
}

// ── Kolom cart sudah ada? (migrasi 2026121910) ───────────────
// VPS versi ini boleh jalan SEBELUM migrasi di-apply. cartSchemaState():
//   "ready"   kolom cart ada → query sadar keranjang;
//   "missing" Postgres/PostgREST menjawab TEGAS bahwa kolomnya tidak ada → belum mungkin
//             ada order keranjang → bentuk query lama aman;
//   "unknown" pengecekan gagal karena sebab lain (jaringan, DB down, fetch melempar) →
//             pemanggil WAJIB menggagalkan pekerjaannya (JANGAN jatuh ke bentuk lama:
//             dengan bentuk lama nominal uang masuk bisa cocok dengan pecahan satu baris
//             keranjang).
// "ready" disimpan selamanya; "missing" dicek lagi tiap 5 menit; "unknown" tidak disimpan.
const READY_RECHECK_MS = 5 * 60 * 1000;
const readyCache = new WeakMap(); // db → { state, at }
const isMissingColumn = (error) =>
  !!error && (error.code === "42703" || (error.code === "PGRST204" && /cart_id/i.test(String(error.message || ""))) || /column .*cart_id.* does not exist/i.test(String(error.message || "")));

export async function cartSchemaState(db, now = Date.now()) {
  if (!db) return "unknown";
  const hit = readyCache.get(db);
  if (hit && (hit.state === "ready" || now - hit.at < READY_RECHECK_MS)) return hit.state;
  let state;
  try {
    const { error } = await db.from("orders").select("cart_id").limit(1);
    if (!error) state = "ready";
    else if (isMissingColumn(error)) state = "missing";
    else return "unknown";
  } catch {
    return "unknown";
  }
  readyCache.set(db, { state, at: now });
  return state;
}
// true = kolom ada, false = tegas belum ada. Pengecekan gagal → MELEMPAR error (pemanggil
// menggagalkan putarannya dan mencoba lagi nanti), tidak pernah diam-diam "false".
export class CartSchemaUnknownError extends Error {
  constructor() {
    super("cek kolom cart gagal (DB tidak terbaca)");
    this.code = "CART_SCHEMA_UNKNOWN";
  }
}
export async function cartColumnsReady(db, now = Date.now()) {
  const state = await cartSchemaState(db, now);
  if (state === "unknown") throw new CartSchemaUnknownError();
  return state === "ready";
}
export function _resetCartReadyForTest(db) {
  if (db) readyCache.delete(db);
}

// Semua baris satu keranjang, urut cart_index. Gagal baca → null.
export async function loadCartRows(db, cartId, cols = "*") {
  if (!db || !cartId) return null;
  try {
    const { data, error } = await db.from("orders").select(cols).eq("cart_id", cartId).order("cart_index", { ascending: true });
    if (error) return null;
    return data || [];
  } catch {
    return null;
  }
}

// ── QRIS GoPay: nominal yang DITAGIH ─────────────────────────
// Order tunggal ditagih total_idr; keranjang ditagih cart_total_idr SEKALI (baris pertama).
// Baris keranjang lain tidak pernah dicocokkan sendiri-sendiri: total_idr-nya hanya
// pecahan tagihan, dan satu baris terbayar = seluruh keranjang terbayar.
//
// build(q, col) menambahkan filter ke query; col = kolom nominal untuk kelompok itu
// ("total_idr" order tunggal, "cart_total_idr" keranjang). Hasil keranjang dinormalkan:
// total_idr = cart_total_idr, base/kode unik = angka keranjang, cart_lines = jumlah baris.
export async function qrisPayable(db, cols, build) {
  const base = () => db.from("orders").select(cols).eq("payment_method", "qris_gopay");
  const state = await cartSchemaState(db);
  // Tidak tahu apakah ada keranjang → GAGALKAN pencarian (pemanggil memperlakukannya seperti
  // gagal baca DB biasa: "lookup_failed" + alert cek manual). Jangan pakai bentuk lama.
  if (state === "unknown") return { data: null, error: { code: "CART_SCHEMA_UNKNOWN", message: "cek kolom cart gagal — pencarian order dibatalkan" } };
  if (state === "missing") return build(base(), "total_idr");
  // payment_meta hanya ditambahkan bila pemanggil belum memintanya (jangan dobel di select).
  const withCart = `${cols}, cart_id, cart_index, cart_size, cart_code, cart_total_idr${/(^|,)\s*payment_meta\s*(,|$)/.test(cols) ? "" : ", payment_meta"}`;
  const sel = () => db.from("orders").select(withCart).eq("payment_method", "qris_gopay");
  let singles;
  let carts;
  try {
    [singles, carts] = await Promise.all([
      build(sel().is("cart_id", null), "total_idr"),
      build(sel().eq("cart_index", 1), "cart_total_idr"),
    ]);
  } catch (e) {
    return { data: null, error: { code: "QRIS_LOOKUP_THREW", message: e?.message || String(e) } };
  }
  const error = singles?.error || carts?.error || null;
  if (error) return { data: null, error };
  return { data: [...(singles.data || []), ...(carts.data || []).map(asCartBill)], error: null };
}

export function asCartBill(row) {
  const cm = row?.payment_meta?.cart || {};
  return {
    ...row,
    total_idr: row.cart_total_idr,
    cart_lines: Number(row.cart_size) || 1,
    payment_meta: {
      ...(row.payment_meta || {}),
      ...(cm.base_total_idr != null ? { base_total_idr: cm.base_total_idr } : {}),
      ...(cm.unique_code_idr != null ? { unique_code_idr: cm.unique_code_idr } : {}),
    },
  };
}

// Label untuk pesan admin: "SKY-… (keranjang 3 item)".
export const cartLabel = (o) => (o && o.cart_id ? ` (keranjang ${Number(o.cart_lines || o.cart_size) || "?"} item)` : "");

// ── Tanda "VPS ini sadar keranjang" untuk web ────────────────
// /api/orders/cart di web MENOLAK checkout keranjang kecuali baris settings ini ada dan
// masih segar (web: lib/cart.ts CART_VPS_READY_KEY / cartVpsReady, batas 15 menit). VPS
// menulisnya saat menyala lalu tiap 5 menit, HANYA bila kolom cart sudah ada (migrasi
// 2026121910 di-apply). Jadi urutan deploy dipaksa: migrasi → VPS → baru web bisa membuat
// keranjang. VPS mati / versi lama → tanda basi → web berhenti menerima keranjang baru.
// PENTING: selama masih ada keranjang yang menunggu bayar / bisa dibayar telat (≤ 24 jam),
// VPS TIDAK BOLEH di-rollback ke versi sebelum cart: versi lama mencocokkan uang masuk QRIS
// ke total_idr per baris.
export const CART_VPS_READY_KEY = "cart_vps_ready";
export const CART_VPS_VERSION = 1;
export const CART_VPS_HEARTBEAT_MS = 5 * 60 * 1000;

export async function writeCartVpsReady(db, now = Date.now()) {
  let state;
  try {
    state = await cartSchemaState(db, now);
  } catch {
    state = "unknown";
  }
  if (state !== "ready") return { written: false, reason: state };
  try {
    const at = new Date(now).toISOString();
    const { error } = await db
      .from("settings")
      .upsert({ key: CART_VPS_READY_KEY, value: JSON.stringify({ v: CART_VPS_VERSION, at }), updated_at: at }, { onConflict: "key" });
    if (error) return { written: false, reason: error.message };
    return { written: true };
  } catch (e) {
    return { written: false, reason: e?.message || String(e) };
  }
}

export function startCartVpsHeartbeat(db, { log = console, setIntervalFn = setInterval } = {}) {
  let last = null;
  const beat = async () => {
    const r = await writeCartVpsReady(db);
    const now = r.written ? "aktif" : `belum (${r.reason})`;
    if (now !== last) log.log(`🛒 Keranjang: tanda siap untuk web ${now}`);
    last = now;
  };
  beat().catch(() => {});
  return setIntervalFn(() => { beat().catch(() => {}); }, CART_VPS_HEARTBEAT_MS);
}
