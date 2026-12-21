// ═══════════════════════════════════════════════════════════
// Password / backup code order LOGIN (Sky Login, Heartopia, Petit Planet, Roblox Login,
// Joki MLBB, …) — dekripsi HANYA di VPS.
//
// Browser pembeli mengenkripsi dengan kunci publik (web: lib/login-cred.ts,
// NEXT_PUBLIC_LOGIN_CRED_PUBKEY). Skema = kredensial Joki Sky (src/joki/cred.js):
// RSA-OAEP-256 (3072) membungkus kunci AES-256-GCM acak per nilai. Kunci TERPISAH
// dari Joki: LOGIN_CRED_PRIVKEY (+ cadangan rotasi LOGIN_CRED_PRIVKEY_OLD_*), base64
// PKCS#8 DER, hanya di .env VPS.
//
// Format: "lc1:" + base64(JSON {alg, k, iv, ct}); plaintext JSON {v:1, g, f, s}
//   g = game slug, f = nama field (ikatan: ciphertext tidak bisa dipindah ke field/game lain).
// Isi rahasia TIDAK PERNAH di-log; pesan error generik.
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";

export const LOGIN_CRED_PREFIX = "lc1:";
export const LOGIN_CRED_ALG = "RSA-OAEP-256+A256GCM";
const MAX_LEN = 4000;
const MAX_SECRET = 300;

// Kunci custom_data yang nilainya rahasia akun — SAMA dengan web
// (lib/login-cred.ts LOGIN_SECRET_KEY_RE / lib/checkout-hardening.ts SECRET_KEY_RE).
export const SECRET_KEY_RE = /pass(word|code)?|pwd|sandi|rahasia|backup|otp|2fa|(^|_)pin(_|$|code)|(^|_)tokens?(_|$)|token(id|code|key)|(auth|access|refresh|session|api|login)_?token|secret/i;
const PUBLIC_KEYS = new Set(["pln_token"]);
export function isSecretKey(k) {
  return SECRET_KEY_RE.test(String(k)) && !PUBLIC_KEYS.has(String(k).toLowerCase());
}
/** Nilai rahasia yang masih berarti (bukan kosong / sudah dihapus trigger "•••"). */
export function isLiveSecretValue(v) {
  return typeof v === "string" && v !== "" && !/^•+$/.test(v);
}

function derFromB64(s) {
  return Buffer.from(String(s || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
}
function privFromB64(s) {
  return crypto.createPrivateKey({ key: derFromB64(s), format: "der", type: "pkcs8" });
}

let cache = { src: null, key: null };
export function loginPrivateKey(env = process.env) {
  const raw = env.LOGIN_CRED_PRIVKEY || "";
  if (!raw) return null;
  if (cache.src !== raw) cache = { src: raw, key: privFromB64(raw) };
  return cache.key;
}
/** Kunci aktif dulu, lalu cadangan LOGIN_CRED_PRIVKEY_OLD_* (terbaru dulu). */
export function loginPrivateKeys(env = process.env) {
  const out = [];
  const cur = loginPrivateKey(env);
  if (cur) out.push(cur);
  for (const k of Object.keys(env).filter((x) => /^LOGIN_CRED_PRIVKEY_OLD_/.test(x)).sort().reverse()) {
    try {
      if (env[k]) out.push(privFromB64(env[k]));
    } catch {}
  }
  return out;
}
export function loginCredConfigured(env = process.env) {
  return !!env.LOGIN_CRED_PRIVKEY;
}
/** Kunci publik (base64 SPKI) dari kunci privat env — untuk backfill & skrip kunci. */
export function loginPublicKeyB64(env = process.env) {
  const priv = loginPrivateKey(env);
  if (!priv) return null;
  return crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).toString("base64");
}

export function isLoginCipherText(s) {
  if (typeof s !== "string" || !s.startsWith(LOGIN_CRED_PREFIX) || s.length > MAX_LEN) return false;
  try {
    const j = JSON.parse(Buffer.from(s.slice(LOGIN_CRED_PREFIX.length), "base64").toString("utf8"));
    return !!j && j.alg === LOGIN_CRED_ALG && typeof j.k === "string" && j.k.length >= 300 && typeof j.iv === "string" && j.iv.length === 16 && typeof j.ct === "string" && j.ct.length >= 24;
  } catch {
    return false;
  }
}

/** Enkripsi (VPS: backfill order lama / tes). publicKey = base64 SPKI atau KeyObject. */
export function encryptLoginSecret(secret, { slug, field }, publicKey) {
  if (!publicKey) throw new Error("kunci publik tidak ada");
  const pub = typeof publicKey === "string" ? crypto.createPublicKey({ key: derFromB64(publicKey), format: "der", type: "spki" }) : publicKey;
  const s = String(secret ?? "").slice(0, MAX_SECRET);
  if (!s) throw new Error("nilai kosong");
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify({ v: 1, g: String(slug || ""), f: String(field || ""), s }), "utf8")), c.final(), c.getAuthTag()]);
  const k = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  const env1 = { alg: LOGIN_CRED_ALG, k: k.toString("base64"), iv: iv.toString("base64"), ct: body.toString("base64") };
  return LOGIN_CRED_PREFIX + Buffer.from(JSON.stringify(env1), "utf8").toString("base64");
}

/**
 * Dekripsi (HANYA VPS). slug/field (bila diberikan) harus cocok dengan ikatan di dalam
 * ciphertext. Lempar error generik — tidak pernah memuat isi rahasia.
 */
export function decryptLoginSecret(text, { slug = null, field = null, env = process.env, privateKey = null } = {}) {
  const keys = privateKey ? [typeof privateKey === "string" ? privFromB64(privateKey) : privateKey] : loginPrivateKeys(env);
  if (!keys.length) throw new Error("LOGIN_CRED_PRIVKEY belum di-set");
  if (!isLoginCipherText(text)) throw new Error("format rahasia tidak dikenal");
  let j;
  try {
    j = JSON.parse(Buffer.from(text.slice(LOGIN_CRED_PREFIX.length), "base64").toString("utf8"));
  } catch {
    throw new Error("rahasia tidak bisa dibuka");
  }
  for (const priv of keys) {
    let key;
    try {
      key = crypto.privateDecrypt({ key: priv, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(j.k, "base64"));
    } catch {
      continue;
    }
    try {
      const all = Buffer.from(j.ct, "base64");
      if (key.length !== 32 || all.length < 17) throw new Error("x");
      const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(j.iv, "base64"));
      d.setAuthTag(all.subarray(all.length - 16));
      const p = JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString("utf8"));
      if (slug != null && String(p.g) !== String(slug)) throw new Error("x");
      if (field != null && String(p.f) !== String(field)) throw new Error("x");
      return String(p.s ?? "");
    } catch {
      continue;
    }
  }
  throw new Error("rahasia tidak bisa dibuka");
}

/**
 * custom_data → salinan dengan setiap rahasia teks biasa diganti ciphertext (backfill).
 * Mengembalikan { data, changed } — changed = jumlah nilai yang dienkripsi.
 */
export function sealCustomData(customData, slug, publicKey) {
  const out = { ...(customData || {}) };
  let changed = 0;
  for (const [k, v] of Object.entries(out)) {
    if (!isSecretKey(k) || !isLiveSecretValue(v) || isLoginCipherText(v)) continue;
    out[k] = encryptLoginSecret(v, { slug, field: k }, publicKey);
    changed++;
  }
  return { data: out, changed };
}

/**
 * Buka semua rahasia custom_data untuk admin ("Lihat password"). Nilai lama yang masih
 * teks biasa (sebelum backfill) dikembalikan apa adanya. Error per field → teks generik.
 */
export function revealCustomData(customData, slug, env = process.env) {
  const secrets = {};
  let failed = 0;
  for (const [k, v] of Object.entries(customData || {})) {
    if (!isSecretKey(k) || !isLiveSecretValue(v)) continue;
    if (!isLoginCipherText(v)) {
      secrets[k] = v;
      continue;
    }
    try {
      secrets[k] = decryptLoginSecret(v, { slug, field: k, env });
    } catch {
      secrets[k] = "(tidak bisa dibuka)";
      failed++;
    }
  }
  return { secrets, failed };
}
