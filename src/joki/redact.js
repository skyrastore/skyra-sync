// ═══════════════════════════════════════════════════════════
// Joki — detektor & redaksi KREDENSIAL di teks bebas (Notes, Feedback, catatan worker,
// catatan finance). Pembeli lama kadang menulis email + password di kolom catatan.
// Teks yang terdeteksi diganti utuh dengan REDACTED (tidak pernah dicatat isinya).
// Lebih baik terlalu banyak meredaksi daripada membocorkan.
// ═══════════════════════════════════════════════════════════
export const REDACTED = "[kredensial dihapus]";

const EMAIL = /[^\s@:;,()\[\]<>"']+@[^\s@:;,()\[\]<>"']+\.[a-z]{2,}/i;
const KW = "(?:pass(?:word|wd|nya)?|pw|pwd|sandi|kata\\s*sandi|katasandi)";
const B = "(?:^|[^a-z])";
const RX = [
  // kata kunci + ":"/"=" + nilai: "pw: abc", "password=xyz", "sandi : 123"
  new RegExp(`${B}${KW}\\s*[:=]\\s*\\S+`, "i"),
  // kata kunci + token yang memuat angka/simbol: "pw Abc123!", "passnya rahasia99"
  new RegExp(`${B}${KW}\\s*(?:nya\\s*)?(?:adalah|is|:)?\\s*(?=\\S*[0-9!#$%^&*_.@])\\S{4,}`, "i"),
  // kata kunci + ≤2 kata pengisi + token berangka: "kata sandi baru Sky2024", "pw nya adalah abc123"
  new RegExp(`${B}${KW}(?:\\s+[a-z]{1,8}){0,2}\\s+(?=\\S*[0-9])\\S{4,}`, "i"),
  // pola "user/pass", "email/password", "akun / pw"
  new RegExp(`${B}(?:user(?:name)?|e-?mail|akun|id|login)\\s*/\\s*${KW}(?:[^a-z]|$)`, "i"),
  // "nama@mail.com / rahasia", "nama@mail.com | rahasia"
  new RegExp(`${EMAIL.source}\\s*(?:/|\\|\\|?)\\s*\\S{3,}`, "i"),
];
const KW_ANY = new RegExp(`${B}${KW}(?:[^a-z]|$)`, "i");

/** Teks berisi (kemungkinan) kredensial akun? */
export function looksLikeCredential(text) {
  const s = String(text ?? "");
  if (!s) return false;
  if (EMAIL.test(s) && KW_ANY.test(s)) return true; // "login gmail a@b.com pw xxx"
  return RX.some((r) => r.test(s));
}

/** Kembalikan [teksAman, diredaksi?]. */
export function redactText(text) {
  if (looksLikeCredential(text)) return [REDACTED, true];
  return [text, false];
}

// Kolom yang bukan teks bebas (URL foto, base64) — dilewati pemindai.
const SKIP_KEYS = new Set(["legacy_url", "storage_path", "ciphertext"]);
/** Cari string berpola kredensial di objek bersarang. Kembalikan daftar path (tanpa isi). */
export function findCredentialStrings(obj, path = "") {
  const out = [];
  if (obj == null) return out;
  if (typeof obj === "string") {
    if (looksLikeCredential(obj)) out.push(path || "(root)");
    return out;
  }
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => out.push(...findCredentialStrings(v, `${path}[${i}]`)));
    return out;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) if (!SKIP_KEYS.has(k)) out.push(...findCredentialStrings(v, path ? `${path}.${k}` : k));
  }
  return out;
}
