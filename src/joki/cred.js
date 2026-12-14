// ═══════════════════════════════════════════════════════════
// Joki (Sky) — kredensial akun pembeli (DESIGN Joki §3).
//
// Hybrid: RSA-OAEP-256 (3072) membungkus kunci AES-256-GCM acak per kredensial.
// Format teks: "v1:" + base64(JSON {alg, k, iv, ct})
//   k  = base64 RSA-OAEP(SHA-256) atas 32 byte kunci AES
//   iv = base64 12 byte
//   ct = base64 ciphertext AES-GCM + tag 16 byte di ujung (gaya WebCrypto)
// Kunci publik di web (NEXT_PUBLIC_JOKI_CRED_PUBKEY, base64 SPKI DER) → web hanya
// bisa MENGENKRIPSI. Kunci privat hanya di .env VPS (JOKI_CRED_PRIVKEY, base64
// PKCS#8 DER) → dekripsi hanya di VPS. Isi kredensial tidak pernah di-log.
//
// Plaintext = JSON {v:1, platform, login, password, oid?}. oid (order_id) bila
// diisi saat enkripsi → dicek saat dekripsi (ciphertext tidak bisa dipindah ke
// order lain).
// ═══════════════════════════════════════════════════════════

import crypto from "node:crypto";

export const CRED_PREFIX = "v1:";
export const CRED_ALG = "RSA-OAEP-256+A256GCM";
const MAX_FIELD = 300;

function derFromB64(s) {
  const t = String(s || "").replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Buffer.from(t, "base64");
}

let cachedPriv = null;
let cachedPrivSrc = null;
/** Kunci privat dari env (cache per nilai env). null bila belum di-set. */
export function privateKeyFromEnv(env = process.env) {
  const raw = env.JOKI_CRED_PRIVKEY || "";
  if (!raw) return null;
  if (cachedPriv && cachedPrivSrc === raw) return cachedPriv;
  cachedPriv = crypto.createPrivateKey({ key: derFromB64(raw), format: "der", type: "pkcs8" });
  cachedPrivSrc = raw;
  return cachedPriv;
}
export function publicKeyFromB64(b64) {
  return crypto.createPublicKey({ key: derFromB64(b64), format: "der", type: "spki" });
}
/** Kunci privat aktif + semua cadangan rotasi (JOKI_CRED_PRIVKEY_OLD_*), aktif dulu. */
export function privateKeysFromEnv(env = process.env) {
  const out = [];
  const cur = privateKeyFromEnv(env);
  if (cur) out.push(cur);
  for (const k of Object.keys(env).filter((x) => /^JOKI_CRED_PRIVKEY_OLD_/.test(x)).sort().reverse()) {
    try {
      if (env[k]) out.push(crypto.createPrivateKey({ key: derFromB64(env[k]), format: "der", type: "pkcs8" }));
    } catch {}
  }
  return out;
}
export function credConfigured(env = process.env) {
  return !!env.JOKI_CRED_PRIVKEY;
}

/** Pasangan kunci baru (base64 DER). Dipakai scripts/joki-cred-keys.mjs & tes. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 3072, publicExponent: 0x10001 });
  return {
    publicKeyB64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKeyB64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

/** Rapikan isi kredensial (tanpa log). */
export function normalizeCred(c) {
  const s = (v) => String(v ?? "").trim().slice(0, MAX_FIELD);
  const out = { v: 1, platform: s(c?.platform), login: s(c?.login), password: String(c?.password ?? "").slice(0, MAX_FIELD) };
  if (c?.oid) out.oid = String(c.oid);
  return out;
}

/**
 * Enkripsi (VPS: migrasi order Running dari sheet lama / edit admin).
 * @param cred {platform, login, password, oid?}
 * @param publicKey KeyObject atau base64 SPKI. Default: turunkan dari kunci privat env.
 */
export function encryptCred(cred, publicKey = null, env = process.env) {
  let pub = publicKey;
  if (!pub) {
    const priv = privateKeyFromEnv(env);
    if (!priv) throw new Error("JOKI_CRED_PRIVKEY belum di-set");
    pub = crypto.createPublicKey(priv);
  } else if (typeof pub === "string") pub = publicKeyFromB64(pub);
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(Buffer.from(JSON.stringify(normalizeCred(cred)), "utf8")), c.final(), c.getAuthTag()]);
  const k = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, key);
  const env1 = { alg: CRED_ALG, k: k.toString("base64"), iv: iv.toString("base64"), ct: body.toString("base64") };
  return CRED_PREFIX + Buffer.from(JSON.stringify(env1), "utf8").toString("base64");
}

/** Bentuk ciphertext valid (tanpa dekripsi) — dipakai validasi input web/DB. */
export function isCipherText(s) {
  if (typeof s !== "string" || !s.startsWith(CRED_PREFIX) || s.length > 8000) return false;
  try {
    const j = JSON.parse(Buffer.from(s.slice(CRED_PREFIX.length), "base64").toString("utf8"));
    return j && j.alg === CRED_ALG && typeof j.k === "string" && typeof j.iv === "string" && typeof j.ct === "string";
  } catch {
    return false;
  }
}

/**
 * Dekripsi (HANYA VPS). Lempar error generik bila rusak / kunci salah / oid beda.
 * Pesan error tidak pernah memuat isi kredensial.
 */
export function decryptCred(text, { orderId = null, privateKey = null, env = process.env } = {}) {
  const keys = privateKey ? [typeof privateKey === "string" ? crypto.createPrivateKey({ key: derFromB64(privateKey), format: "der", type: "pkcs8" }) : privateKey] : privateKeysFromEnv(env);
  if (!keys.length) throw new Error("JOKI_CRED_PRIVKEY belum di-set");
  if (!isCipherText(text)) throw new Error("format kredensial tidak dikenal");
  let j;
  try {
    j = JSON.parse(Buffer.from(text.slice(CRED_PREFIX.length), "base64").toString("utf8"));
  } catch {
    throw new Error("kredensial tidak bisa dibuka");
  }
  // Rotasi kunci: coba kunci aktif dulu, lalu cadangan JOKI_CRED_PRIVKEY_OLD_*.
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
      const c = JSON.parse(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]).toString("utf8"));
      // Ikatan order wajib: bila orderId diminta, oid HARUS ada dan sama.
      if (orderId && (!c.oid || String(c.oid) !== String(orderId))) throw new Error("x");
      return { platform: String(c.platform || ""), login: String(c.login || ""), password: String(c.password || "") };
    } catch {
      continue;
    }
  }
  throw new Error("kredensial tidak bisa dibuka");
}

/**
 * Kolom Credentials sheet lama → {platform, login, password} (port parsing getWorkerData).
 * "Platform||email|||password" / "Platform||email" / "Platform||Platform||email|||pw".
 * null bila bukan Via Login / kosong.
 */
export function parseLegacyCred(cell, loginMethod, loginPlatform = "") {
  if (String(loginMethod || "") !== "Via Login") return null;
  const cred = String(cell || "");
  const first = cred.indexOf("||");
  if (first < 0) return null;
  const lp = cred.slice(0, first);
  const rest = cred.slice(first + 2);
  let login = rest;
  let password = "";
  if (rest.indexOf("|||") >= 0) {
    const ep = rest.split("|||");
    login = ep[0] || "";
    password = ep[1] || "";
  }
  if (lp && login.indexOf(`${lp}||`) === 0) login = login.slice(lp.length + 2);
  if (!login && !password) return null;
  if (!password && /^\*+$/.test(login.trim())) return null; // sudah dimask di sheet lama
  return { platform: lp || String(loginPlatform || ""), login, password };
}

/**
 * HMAC penanda perubahan kredensial (mode bayangan) — kunci rahasia diturunkan dari
 * kunci privat, jadi hash ini tidak bisa dipakai menebak password tanpa .env VPS.
 */
export function credFingerprint(cred, env = process.env) {
  const priv = privateKeyFromEnv(env);
  if (!priv) throw new Error("JOKI_CRED_PRIVKEY belum di-set");
  const secret = crypto.createHash("sha256").update(priv.export({ format: "der", type: "pkcs8" })).update("jsky-cred-fp").digest();
  const n = normalizeCred(cred);
  return crypto.createHmac("sha256", secret).update(JSON.stringify([n.platform, n.login, n.password])).digest("hex");
}

export const PURGE_DAYS = 7;
/** purge_after = waktu selesai/batal/refund + 7 hari. */
export function purgeAfter(endedAt = new Date(), days = PURGE_DAYS) {
  return new Date(new Date(endedAt).getTime() + days * 864e5).toISOString();
}
