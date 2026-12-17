// ═══════════════════════════════════════════════════════════
// Cermin gambar game.
//
// Pembeli TIDAK boleh melihat nama supplier. Gambar kartu game dari katalog
// supplier beralamat di CDN supplier, jadi "copy image address" membocorkannya.
// Modul ini mengunduh gambar itu ke disk VPS dan menyajikannya sendiri di
//   GET {PUBLIC_API_BASE}/img/g/<32 hex>.<avif|webp|png|jpg>
// Nama file = sha256(alamat ASLI) → stabil selama alamat asli sama, dan tidak
// memuat nama supplier, hash asli, maupun slug.
//
// Env (bukan rahasia; default sudah cukup):
//   IMAGE_MIRROR_DIR          folder file (default <repo>/data/img-mirror)
//   PUBLIC_API_BASE           alamat publik VPS (default PUBLIC_VPS_ORIGIN / https://api.skyra.id)
//   IMAGE_MIRROR_MAX_PER_RUN  batas unduhan baru per putaran sync (default 20)
//
// Belum ada pembersihan file lama yang sudah tidak dirujuk (ukurannya kecil).
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Host CDN supplier. Tambah di sini kalau supplier pindah CDN (samakan dengan lib/game-image.ts di web). */
export const SUPPLIER_IMAGE_HOSTS = ["uniplay.id", "digivospaces.b-cdn.net"];

export const MIRROR_EXTS = ["avif", "webp", "png", "jpg"];
const CONTENT_TYPE_BY_EXT = { avif: "image/avif", webp: "image/webp", png: "image/png", jpg: "image/jpeg" };
const EXT_BY_CONTENT_TYPE = { "image/avif": "avif", "image/webp": "webp", "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg" };

export const MIRROR_MIN_BYTES = 200;
export const MIRROR_MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;
const FAIL_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const ROUTE_RE = /^\/img\/g\/([a-f0-9]{32})\.(avif|webp|png|jpg)$/;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function mirrorDir(env = process.env) {
  return path.resolve(env.IMAGE_MIRROR_DIR || path.join(REPO_ROOT, "data", "img-mirror"));
}

export function publicBase(env = process.env) {
  return String(env.PUBLIC_API_BASE || env.PUBLIC_VPS_ORIGIN || "https://api.skyra.id").replace(/\/+$/, "");
}

export function maxPerRun(env = process.env) {
  const raw = String(env.IMAGE_MIRROR_MAX_PER_RUN ?? "").trim();
  if (!raw) return 20; // kosong / tidak diisi = bawaan (bukan 0)
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 20;
}

function parseUrl(url) {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

function isSupplierHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/\.$/, "");
  return SUPPLIER_IMAGE_HOSTS.some((s) => h === s || h.endsWith(`.${s}`));
}

/** True kalau alamat menunjuk ke CDN supplier (cocok host, huruf besar/kecil diabaikan). */
export function isSupplierImage(url) {
  if (typeof url !== "string" || !url) return false;
  const u = parseUrl(url.trim());
  return !!u && isSupplierHost(u.hostname);
}

/** Kunci file: 32 hex pertama sha256(alamat asli). */
export function mirrorKey(url) {
  return crypto.createHash("sha256").update(String(url), "utf8").digest("hex").slice(0, 32);
}

export function mirrorPublicUrl(key, ext, env = process.env) {
  return `${publicBase(env)}/img/g/${key}.${ext}`;
}

// Jenis file dari isi (bukan dari header supplier). null = tidak dikenal.
function sniffExt(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp" && /avif|avis/.test(buf.toString("latin1", 8, 40))) return "avif";
  return null;
}

// Isi yang berawalan "<" (HTML/SVG/XML) tidak pernah disimpan, apa pun header-nya.
function looksLikeMarkup(buf) {
  const head = buf.toString("latin1", 0, 256).replace(/^\uFEFF|^\xEF\xBB\xBF/, "").trimStart();
  return head.startsWith("<");
}

async function existingFile(dir, key) {
  for (const ext of MIRROR_EXTS) {
    try {
      const st = await fs.promises.lstat(path.join(dir, `${key}.${ext}`));
      if (st.isFile() && st.size >= MIRROR_MIN_BYTES && st.size <= MIRROR_MAX_BYTES) return ext;
    } catch {
      /* belum ada */
    }
  }
  return null;
}

async function readCapped(res) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MIRROR_MAX_BYTES) throw new Error("terlalu besar");
    return buf;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MIRROR_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("terlalu besar");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

// Unduh dengan redirect manual: tiap lompatan wajib https + host supplier yang dikenal
// (tidak bisa dibelokkan ke host lain / IP privat).
async function download(url, fetchImpl) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = parseUrl(current);
    if (!u || u.protocol !== "https:" || !isSupplierHost(u.hostname) || u.username || u.password || (u.port && u.port !== "443")) {
      throw new Error(hop === 0 ? "alamat ditolak" : "redirect ditolak");
    }
    const res = await fetchImpl(u.href, { redirect: "manual", signal, headers: { accept: "image/avif,image/webp,image/png,image/jpeg" } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error(`redirect tanpa tujuan (${res.status})`);
      current = new URL(loc, u).href;
      continue;
    }
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    const type = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!type.startsWith("image/") || type === "image/svg+xml") throw new Error("bukan gambar raster");
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MIRROR_MAX_BYTES) throw new Error("terlalu besar");
    const buf = await readCapped(res);
    if (buf.length < MIRROR_MIN_BYTES) throw new Error("terlalu kecil");
    if (looksLikeMarkup(buf)) throw new Error("isi bukan gambar raster");
    // Jenis file HANYA dari isi (magic bytes). Header supplier tidak dipercaya: isi yang
    // bukan avif/webp/png/jpg (gif, teks, dsb.) tidak disimpan sama sekali (QC 17/12/2026).
    const ext = sniffExt(buf);
    if (!ext) throw new Error("isi bukan avif/webp/png/jpg");
    return { buf, ext };
  }
  throw new Error("terlalu banyak redirect");
}

// ── Cek alamat publik (QC 17/12/2026) ────────────────────────
// Sebelum alamat cermin ditulis ke games.image_url, pastikan alamat itu BENAR-BENAR bisa
// dibuka dari luar (nginx/Cloudflare meneruskan /img/g ke proses ini). Kalau tidak, kartu
// game akan kosong. Hasil diingat: sukses 10 menit, gagal 2 menit (satu HEAD, bukan per gambar).
// Matikan hanya bila VPS tidak bisa membuka alamat publiknya sendiri: IMAGE_MIRROR_VERIFY=off
// (setelah dicek manual dengan curl dari luar).
const VERIFY_OK_MS = 10 * 60 * 1000;
const VERIFY_FAIL_MS = 2 * 60 * 1000;
const verifyState = { okUntil: 0, failUntil: 0, warned: false };
export async function verifyPublicUrl(publicUrl, deps = {}) {
  const env = deps.env || process.env;
  if (String(env.IMAGE_MIRROR_VERIFY || "").trim().toLowerCase() === "off") return true;
  const now = deps.now ? deps.now() : Date.now();
  if (verifyState.okUntil > now) return true;
  if (verifyState.failUntil > now) return false;
  const log = deps.log || ((m) => console.warn(m));
  let ok = false;
  let why = "";
  try {
    const res = await (deps.verifyFetch || globalThis.fetch)(publicUrl, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(8000) });
    const type = String(res.headers.get("content-type") || "").toLowerCase();
    ok = res.status === 200 && type.startsWith("image/");
    if (!ok) why = `HTTP ${res.status} ${type.split(";")[0] || "tanpa content-type"}`;
  } catch (err) {
    why = String(err?.name === "TimeoutError" ? "timeout" : err?.message || err).slice(0, 80);
  }
  if (ok) {
    verifyState.okUntil = now + VERIFY_OK_MS;
    verifyState.warned = false;
    return true;
  }
  verifyState.failUntil = now + VERIFY_FAIL_MS;
  if (!verifyState.warned) {
    verifyState.warned = true;
    try {
      log(`[img-mirror] alamat publik cermin TIDAK bisa dibuka (${why}) — games.image_url tidak diubah. Cek nginx/Cloudflare untuk /img/g/.`);
    } catch {
      /* abaikan */
    }
  }
  return false;
}

// Kunci yang baru saja gagal tidak dicoba lagi sampai masa tunggu lewat, supaya
// gambar rusak tidak menghabiskan jatah per putaran terus-menerus.
const failedUntil = new Map();
export function _resetMirrorState() {
  failedUntil.clear();
  warnedHosts.clear();
  verifyState.okUntil = 0;
  verifyState.failUntil = 0;
  verifyState.warned = false;
}

/**
 * Cerminkan satu gambar supplier. Mengembalikan alamat publik, atau null kalau
 * gagal / bukan host supplier / jatah habis. TIDAK pernah melempar error.
 * deps: { fetchImpl, dir, env, budget: { left }, log, now }
 */
export async function mirrorImage(url, deps = {}) {
  const log = deps.log || ((m) => console.warn(m));
  let key = "";
  try {
    const env = deps.env || process.env;
    if (typeof url !== "string" || !isSupplierImage(url)) return null;
    const dir = deps.dir || mirrorDir(env);
    key = mirrorKey(url);
    const have = await existingFile(dir, key);
    // Tes menyuntik fetchImpl (tanpa jaringan) → verifikasi hanya jalan kalau diminta lewat deps.verify.
    const verify = deps.verify ?? (deps.fetchImpl ? null : verifyPublicUrl);
    const publish = async (ext) => {
      const pub = mirrorPublicUrl(key, ext, env);
      if (verify && !(await verify(pub, deps))) return null;
      return pub;
    };
    if (have) return await publish(have);

    const now = deps.now ? deps.now() : Date.now();
    if ((failedUntil.get(key) || 0) > now) return null;
    if (deps.budget) {
      if (!(deps.budget.left > 0)) {
        deps.budget.deferred = (deps.budget.deferred || 0) + 1;
        return null;
      }
      deps.budget.left -= 1;
    }

    let got;
    try {
      got = await download(url.trim(), deps.fetchImpl || globalThis.fetch);
    } catch (err) {
      failedUntil.set(key, now + FAIL_COOLDOWN_MS);
      throw err;
    }
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.tmp-${key}-${crypto.randomBytes(6).toString("hex")}`);
    try {
      await fs.promises.writeFile(tmp, got.buf, { mode: 0o644, flag: "wx" });
      await fs.promises.rename(tmp, path.join(dir, `${key}.${got.ext}`));
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
    return await publish(got.ext);
  } catch (err) {
    try {
      log(`[img-mirror] gagal ${key || "?"}: ${String(err?.name === "TimeoutError" ? "timeout" : err?.message || err).slice(0, 120)}`);
    } catch {
      /* log tidak boleh menjatuhkan sync */
    }
    return null;
  }
}

const warnedHosts = new Set();

/**
 * Alamat gambar yang boleh DISIMPAN di games.image_url oleh sync.
 *   - terkunci (image_locked)      → nilai lama, tidak disentuh
 *   - upstream kosong              → null (perilaku lama)
 *   - berhasil dicerminkan         → alamat cermin
 *   - gagal / jatah habis / host tidak dikenal → nilai lama (game baru: null)
 * Alamat supplier tidak pernah dikembalikan sebagai nilai BARU.
 */
export async function resolveGameImageUrl({ upstream, existing = null, locked = false }, deps = {}) {
  const prev = existing || null;
  if (locked) return prev;
  if (!upstream) return null;
  const mirrored = await mirrorImage(upstream, deps);
  if (mirrored) return mirrored;
  if (!isSupplierImage(upstream)) {
    const host = parseUrl(upstream)?.hostname || "?";
    if (!warnedHosts.has(host)) {
      warnedHosts.add(host);
      (deps.log || ((m) => console.warn(m)))(`[img-mirror] host gambar tidak dikenal, dilewati: ${host} (tambahkan ke SUPPLIER_IMAGE_HOSTS bila ini CDN supplier)`);
    }
  }
  return prev;
}

/**
 * Sekali jalan: cerminkan semua games.image_url yang masih beralamat supplier.
 * Dipakai scripts/mirror-game-images.mjs. dry = hanya menghitung.
 */
export async function migrateSupplierImages({ supabase, dry = false, limit = Infinity, sleepMs = 150 }, deps = {}) {
  const { data, error } = await supabase.from("games").select("id, slug, image_url, image_locked");
  if (error) throw new Error(`baca games gagal: ${error.message}`);
  const rows = (data || []).filter((g) => isSupplierImage(g.image_url));
  const out = { found: rows.length, mirrored: [], failed: [], locked: [], pending: [] };
  for (const g of rows) {
    if (g.image_locked === true) {
      out.locked.push(g.slug);
      continue;
    }
    if (out.mirrored.length + out.failed.length >= limit || dry) {
      out.pending.push(g.slug);
      continue;
    }
    const mirrored = await mirrorImage(g.image_url, deps);
    if (!mirrored) {
      out.failed.push(g.slug);
    } else {
      const { error: upErr } = await supabase.from("games").update({ image_url: mirrored }).eq("id", g.id).eq("image_url", g.image_url);
      if (upErr) out.failed.push(g.slug);
      else {
        out.mirrored.push(g.slug);
        out.sample ||= mirrored;
      }
    }
    if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
  }
  return out;
}

function notFound(res, respond) {
  if (respond) return respond(res, 404, { error: "not found" });
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
}

/**
 * GET/HEAD /img/g/<32 hex>.<ext> — publik, hanya-baca, tanpa HMAC.
 * Yang diperiksa adalah req.url MENTAH (tanpa decode / normalisasi), jadi
 * "..", "%2e", huruf besar, segmen tambahan → 404. Hanya file biasa (bukan
 * symlink) di dalam folder cermin, dengan Content-Type dari ekstensi.
 */
export async function handleMirrorRequest(req, res, deps = {}) {
  try {
    const raw = String(req.url || "").split("?")[0];
    const m = ROUTE_RE.exec(raw);
    if (!m || (req.method !== "GET" && req.method !== "HEAD")) return notFound(res, deps.respond);
    const dir = deps.dir || mirrorDir(deps.env || process.env);
    let fh;
    try {
      fh = await fs.promises.open(path.join(dir, `${m[1]}.${m[2]}`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      return notFound(res, deps.respond);
    }
    let st;
    try {
      st = await fh.stat();
    } catch {
      st = null;
    }
    if (!st || !st.isFile() || st.size < MIRROR_MIN_BYTES || st.size > MIRROR_MAX_BYTES) {
      await fh.close().catch(() => {});
      return notFound(res, deps.respond);
    }
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPE_BY_EXT[m[2]],
      "Content-Length": st.size,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      await fh.close().catch(() => {});
      return res.end();
    }
    const stream = fh.createReadStream({ start: 0, end: st.size - 1 });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    console.error("[img-mirror] route error:", err?.message || err);
    if (!res.headersSent) return notFound(res, deps.respond);
    res.destroy();
  }
}
