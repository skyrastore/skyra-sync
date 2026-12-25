adstore-prices.js// ═══════════════════════════════════════════════════════════
// Cek harga publik adstore.id tiap jam → LPH (lewat Apps Script).
//
// Owner 15/12/2026: tugas terjadwal Claude (WebFetch) diam-diam membaca
// halaman versi cache lama, harga web tertinggal berhari-hari. VPS bisa
// membaca adstore langsung (tanpa login → harga PUBLIK, bukan reseller).
//
// Alur per game:
//   1. Ambil halaman 2× dengan ?nocache=<acak> yang berbeda.
//   2. Parse <input name="product"> + <label><a>NAMA</a><a>HARGA</a></label>.
//   3. Harga SAH = sama di kedua bacaan (beda → abaikan produk itu).
//   4. Kirim ke Apps Script "adstore_prices_apply": Apps Script yang menulis
//      kolom harga + tabel RIWAYAT (hanya yang berubah; lonjakan >30% ditahan).
//   5. Gagal baca / harga ditahan / cakupan rendah → peringatan panel + notif HP
//      (tanpa angka harga: admin tidak boleh melihat modal), maksimal 1×/hari/game.
//
// Item BARU / ARSIP tetap urusan tugas terjadwal Claude (lebih jarang).
// Matikan: ADSTORE_PRICES_ENABLED=false. Jadwal: ADSTORE_PRICES_CRON (default menit 23 tiap jam).
// ═══════════════════════════════════════════════════════════

import cron from "node-cron";
import { callScript } from "./manual-order.js";
import { callWithLockRetry } from "./apps-script-lock-retry.js";
import { recordAlert } from "./admin-alerts.js";
import { checkMissing } from "./adstore-missing.js";

export const ADSTORE_SOURCES = [
  { slug: "roblox-username", sheet: "ROBLOX USN", label: "Robux USN", mode: "per100" },
  { slug: "heartopia", sheet: "HEARTOPIA 2", label: "Heartopia (adstore)" },
  { slug: "sky-childern-of-the-light", sheet: "SKY ID", label: "Sky ID" },
  { slug: "petit-planet", sheet: "PETIT PLANET 2", label: "Petit Planet (adstore)" },
];

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

const decode = (s) =>
  String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();

export const normName = (s) => decode(s).toLowerCase();

// Teks harga → angka. Hanya SATU kelompok angka yang diterima ("12500", "Rp 12.500",
// "12.500,00"); dua angka (harga coret + diskon) atau di luar Rp100–Rp50jt → null.
export const MIN_PRICE = 100;
export const MAX_PRICE = 50_000_000;
export function parsePrice(text) {
  const groups = String(text || "").match(/\d[\d.,]*/g) || [];
  if (groups.length !== 1) return null;
  const g = groups[0].replace(/[.,]\d{2}$/.test(groups[0]) && /[.,]\d{3}/.test(groups[0]) ? /[.,]\d{2}$/ : /$^/, "");
  const n = Number(g.replace(/[.,]/g, ""));
  return Number.isFinite(n) && n >= MIN_PRICE && n <= MAX_PRICE ? n : null;
}

// HTML halaman game adstore → Map(nama → harga). Produk tanpa nama ("1"/kosong)
// dan harga bukan angka dilewati. Daftar muncul dua kali di halaman: duplikat
// dengan harga sama digabung; nama sama tapi harga beda → dibuang (tidak pasti).
export function parseAdstore(html) {
  const out = new Map();
  const bad = new Set();
  // Nilai atribut boleh berisi ">" (mis. onchange="a=>b"): lewati string berkutip utuh.
  const ATTRS = `(?:[^>"']|"[^"]*"|'[^']*')*`;
  const re = new RegExp(`<input\\b${ATTRS}?\\sname=["']product["']${ATTRS}>\\s*<label\\b${ATTRS}>([\\s\\S]*?)<\\/label>`, "gi");
  let m;
  while ((m = re.exec(String(html || "")))) {
    const anchors = [...m[1].matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((a) => decode(a[1]));
    if (anchors.length < 2) continue;
    const name = anchors[0];
    const price = parsePrice(anchors[1]);
    if (!name || /^\d+$/.test(name) || price == null) continue;
    if (out.has(name) && out.get(name) !== price) bad.add(name);
    else out.set(name, price);
  }
  for (const n of bad) out.delete(n);
  return out;
}

// Dua bacaan → hanya produk yang ada di keduanya dengan harga sama.
export function agree(a, b) {
  const out = new Map();
  for (const [k, v] of a) if (b.get(k) === v) out.set(k, v);
  return out;
}

// Harga per 100 Robux: paket "100 Robux", kalau tidak ada → paket terkecil.
export function robuxPer100(prices) {
  let best = null;
  for (const [name, price] of prices) {
    const m = /^(\d+)\s*robux$/i.exec(name);
    if (!m) continue;
    const qty = Number(m[1]);
    if (qty === 100) return price;
    if (qty > 0 && (!best || qty < best.qty)) best = { qty, price };
  }
  return best ? Math.round((best.price / best.qty) * 100) : null;
}

export async function fetchPage(slug, { fetchImpl = fetch, timeoutMs = 25_000, tag = "" } = {}) {
  const url = `https://adstore.id/games/${slug}?nocache=${Date.now()}${tag}${Math.floor(Math.random() * 1e6)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { "user-agent": UA, "cache-control": "no-cache", pragma: "no-cache" }, signal: controller.signal, redirect: "follow" });
    const text = await res.text();
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    if (/Just a moment|cf-challenge|Attention Required/i.test(text)) return { ok: false, reason: "diblokir Cloudflare" };
    return { ok: true, html: text };
  } catch (e) {
    return { ok: false, reason: e?.name === "AbortError" ? "timeout" : String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

// Baca satu game: 2 bacaan wajib sepakat. Mengembalikan { ok, prices|per100, reason }.
export async function readSource(src, deps = {}) {
  const fetchP = deps.fetchPage || fetchPage;
  const a = await fetchP(src.slug, { ...deps, tag: "a" });
  if (!a.ok) return { ok: false, reason: a.reason };
  const b = await fetchP(src.slug, { ...deps, tag: "b" });
  if (!b.ok) return { ok: false, reason: b.reason };
  const pa = parseAdstore(a.html);
  const pb = parseAdstore(b.html);
  if (!pa.size || !pb.size) return { ok: false, reason: "tidak ada harga terbaca (format halaman berubah?)" };
  const prices = agree(pa, pb);
  if (!prices.size) return { ok: false, reason: "dua bacaan tidak sama" };
  if (src.mode === "per100") {
    const per100 = robuxPer100(prices);
    if (!per100) return { ok: false, reason: "paket Robux tidak terbaca" };
    return { ok: true, per100, count: prices.size };
  }
  return { ok: true, prices: Object.fromEntries(prices), count: prices.size };
}

// Satu peringatan per game per hari (WIB) untuk masalah yang sama — cek tiap jam
// tidak boleh membanjiri notif HP.
const alerted = new Map();
const wibDay = (d = new Date()) => new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
export function _resetAdstoreAlerts() { alerted.clear(); }

async function alertOnce(src, kind, text, deps) {
  const key = `${src.slug}|${kind}`;
  const day = wibDay(deps.now ? deps.now() : new Date());
  if (alerted.get(key) === day) return false;
  alerted.set(key, day);
  const rec = deps.recordAlert || recordAlert;
  await rec(text, { kind: "adstore_price", level: "important", title: `Cek harga adstore: ${src.label}` });
  return true;
}

// Daftar nama untuk peringatan: paling banyak `max`, sisanya dijumlahkan.
export function listNames(items, fmt, max = 12) {
  const shown = items.slice(0, max).map(fmt);
  return shown.join(", ") + (items.length > max ? `, dan ${items.length - max} lainnya` : "");
}

// Item baru di adstore (belum ada di sheet) ditampung Apps Script di tab ITEM BARU.
// Peringatan TIDAK memuat harga — panel peringatan dilihat admin, harga supplier hanya di sheet owner.
async function reportNewItems(src, data, deps) {
  const rec = deps.recordAlert || recordAlert;
  const fresh = Array.isArray(data?.new_items) ? data.new_items.filter((x) => x?.paket) : [];
  const promoted = Array.isArray(data?.promoted) ? data.promoted.filter((x) => x?.paket) : [];
  const blocked = Array.isArray(data?.blocked) ? data.blocked.filter((x) => x?.paket) : [];
  if (fresh.length) {
    // Tiap item hanya ditampung sekali, jadi peringatan ini tidak berulang tiap jam.
    await rec(
      `Item baru di adstore: ${src.label}\n${fresh.length} item belum dijual di web: ${listNames(fresh, (x) => `${x.paket} (usul kategori: ${x.kategori || "LAINNYA"})`)}.\nBuka tab ITEM BARU di sheet LPH: isi USD supaya tampil di web, atau beri status ABAIKAN.`,
      { kind: "adstore_new_item", level: "important", title: `Item baru di adstore: ${src.label}` },
    );
  }
  if (promoted.length) {
    await rec(
      `Item baru masuk tabel: ${src.label}\n${listNames(promoted, (x) => x.item || x.paket)} sudah dipindahkan ke tabel harga dan tampil di web setelah sinkron berikutnya.`,
      { kind: "adstore_new_item", level: "info", title: `Item baru masuk tabel: ${src.label}` },
    );
  }
  if (blocked.length) {
    await alertOnce(src, "blocked", `Item baru belum bisa dipindahkan: ${src.label}\n${listNames(blocked, (x) => `${x.paket} (${x.reason || "cek tab ITEM BARU"})`)}. Cek kolom STATUS di tab ITEM BARU.`, deps);
  }
  if (typeof data?.staging === "string" && data.staging.startsWith("error")) {
    await alertOnce(src, "staging", `Cek harga adstore: ${src.label}\nHarga sudah di-update, tapi tab ITEM BARU gagal diproses (${data.staging.slice(0, 120)}).`, deps);
  }
}

export async function checkSource(src, deps = {}) {
  const read = await readSource(src, deps);
  if (!read.ok) {
    await alertOnce(src, "read", `Cek harga adstore: ${src.label}\nHalaman adstore gagal dibaca (${read.reason}). Harga web belum di-update — cek manual https://adstore.id/games/${src.slug}`, deps);
    return { slug: src.slug, ok: false, reason: read.reason };
  }
  const call = deps.callScript || callScript;
  const payload = { action: "adstore_prices_apply", sheet: src.sheet, ...(src.mode === "per100" ? { per100: read.per100 } : { prices: read.prices }) };
  const { data } = await callWithLockRetry(() => call(payload, { timeoutMs: 60_000 }).then((r) => (r.success ? r : { error: r.message })), { label: "adstore", sleep: deps.sleep });
  if (data?.error) {
    await alertOnce(src, "sheet", `Cek harga adstore: ${src.label}\nHarga terbaca tapi gagal ditulis ke sheet (${String(data.error).slice(0, 120)}).`, deps);
    return { slug: src.slug, ok: false, reason: `sheet: ${data.error}` };
  }
  const changed = Array.isArray(data?.changed) ? data.changed : [];
  const held = Array.isArray(data?.held) ? data.held : [];
  if (held.length) {
    await alertOnce(src, "held", `Cek harga adstore: ${src.label}\nPerubahan harga lebih dari 30% DITAHAN (tidak ditulis): ${held.map((h) => h.paket).join(", ")}. Cek manual https://adstore.id/games/${src.slug}`, deps);
  }
  if (data?.low_coverage) {
    await alertOnce(src, "coverage", `Cek harga adstore: ${src.label}\nBanyak paket di sheet tidak ditemukan di adstore (${data.matched}/${data.rows}). Mungkin nama paket berubah — cek manual https://adstore.id/games/${src.slug}`, deps);
  }
  await reportNewItems(src, data, deps);
  // deps.callScript hanya diisi oleh tes
  if (read.prices && !deps.callScript) {
    await checkMissing(src, Object.keys(read.prices)).catch((e) => console.error("[adstore] cek item hilang:", e.message));
  }
  if (changed.length) console.log(`💲 adstore ${src.label}: ${changed.length} harga berubah → ${changed.map((c) => `${c.paket} ${c.old}→${c.new}`).join(", ")}`);
  return { slug: src.slug, ok: true, changed: changed.length, held: held.length };
}

let running = false;
export async function runAdstorePrices(deps = {}) {
  if (running) return { skipped: "running" };
  running = true;
  try {
    const out = [];
    for (const src of deps.sources || ADSTORE_SOURCES) {
      try {
        out.push(await checkSource(src, deps));
      } catch (e) {
        console.error(`[adstore] ${src.slug} error:`, e?.message || e);
        out.push({ slug: src.slug, ok: false, reason: String(e?.message || e) });
      }
    }
    return { results: out };
  } finally {
    running = false;
  }
}

export function startAdstorePrices(env = process.env) {
  if (String(env.ADSTORE_PRICES_ENABLED ?? "true").toLowerCase() === "false") {
    console.log("💲 Cek harga adstore: MATI (ADSTORE_PRICES_ENABLED=false)");
    return null;
  }
  let schedule = env.ADSTORE_PRICES_CRON || "23 * * * *";
  if (!cron.validate(schedule)) {
    console.error(`[adstore] ADSTORE_PRICES_CRON tidak valid ("${schedule}") — pakai default 23 * * * *`);
    schedule = "23 * * * *";
  }
  try {
    console.log(`💲 Cek harga adstore: ${schedule} (WIB)`);
    return cron.schedule(schedule, () => {
      runAdstorePrices().catch((e) => console.error("[adstore] run error:", e?.message || e));
    }, { timezone: "Asia/Jakarta" });
  } catch (e) {
    console.error("[adstore] gagal menjadwalkan:", e?.message || e);
    return null;
  }
}
