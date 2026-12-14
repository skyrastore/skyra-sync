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
// Pola tambahan di luar aturan kata-kunci+token (lihat keywordFollowedByToken):
const RX = [
  // pola "user/pass", "email/password", "akun / pw"
  new RegExp(`${B}(?:user(?:name)?|e-?mail|akun|id|login)\\s*/\\s*${KW}(?:[^a-z]|$)`, "i"),
  // "nama@mail.com / rahasia", "nama@mail.com | rahasia"
  new RegExp(`${EMAIL.source}\\s*(?:/|\\|\\|?)\\s*\\S{3,}`, "i"),
];
const KW_ANY = new RegExp(`${B}${KW}(?:[^a-z]|$)`, "i");

// Aturan utama (QC 14/12, utamakan aman): kata kunci sebagai kata utuh / berimbuhan "-nya"
// (pass, passw, passwd, password, pw, pwd, sandi, kata sandi, katasandi, pin akun) yang masih
// DIIKUTI token apa pun (≤6 kata, melewati kata pengisi) dalam kalimat yang sama → kredensial.
// "passage", "bypass", "compass" bukan kata kunci; kata kunci di akhir kalimat tanpa token → lolos.
const KW_WORD = /(?<![\p{L}\p{N}])(kata\s*sandi|katasandi|pin\s+akun|password|passwd|passw|pass|pwd|pw|sandi)(nya)?(?![\p{L}\p{N}])/giu;
const FILLER = new Set(["is", "was", "nya", "adalah", "yaitu", "yakni", "akun", "account", "acc", "my", "the", "ku", "saya", "aku", "baru", "new", "lama", "old",
  "steam", "google", "gmail", "nintendo", "twitch", "facebook", "fb", "huawei", "apple", "email", "e-mail", "login", "sky", ":", "=", "-", "–", ">", "=>", "->"]);
const SENTENCE_END = /[.!?;\n]+(?:\s|$)|\n/;
function keywordFollowedByToken(s) {
  for (const m of s.matchAll(KW_WORD)) {
    let rest = s.slice(m.index + m[0].length);
    const end = rest.search(SENTENCE_END);
    if (end >= 0) rest = rest.slice(0, end);
    const words = rest.split(/\s+/).map((w) => w.replace(/^[:=\-–>"'(\[]+|["')\],]+$/g, "")).filter(Boolean).slice(0, 6);
    if (words.some((w) => !FILLER.has(w.toLowerCase()))) return true;
    // token menempel langsung: "pw:abc", "password=xyz"
    if (/^\s*[:=]\s*\S/.test(s.slice(m.index + m[0].length))) return true;
  }
  return false;
}

/** Teks berisi (kemungkinan) kredensial akun? */
export function looksLikeCredential(text) {
  const s = String(text ?? "");
  if (!s) return false;
  if (EMAIL.test(s) && KW_ANY.test(s)) return true; // "login gmail a@b.com pw xxx"
  if (keywordFollowedByToken(s)) return true;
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
