// Jalankan SEKALI di VPS (folder skyra-sync):  node scripts/login-cred-keys.mjs
// Pasangan kunci RSA-OAEP-3072 untuk password / backup code order LOGIN
// (Sky Login, Heartopia, Petit Planet, Roblox Login, Joki MLBB …). Terpisah dari kunci Joki Sky.
//  - Kunci PRIVAT langsung ditulis ke .env (LOGIN_CRED_PRIVKEY=...) dan TIDAK ditampilkan.
//  - Yang dicetak hanya kunci PUBLIK → Cloudflare Pages (NEXT_PUBLIC_LOGIN_CRED_PUBKEY).
// Menolak menimpa kunci yang sudah ada (cukup cetak ulang kunci publiknya).
// Ganti kunci dengan sengaja: --rotate (kunci lama dicadangkan sebagai
// LOGIN_CRED_PRIVKEY_OLD_<yyyymmddThhmmss>; password lama tetap bisa dibuka).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { generateKeyPair } from "../src/joki/cred.js";
import { upsertEnv } from "./joki-cred-keys.mjs";

export const PRIV = "LOGIN_CRED_PRIVKEY";
export const PUB = "NEXT_PUBLIC_LOGIN_CRED_PUBKEY";

export function publicFromPrivB64(privB64) {
  const priv = crypto.createPrivateKey({ key: Buffer.from(privB64, "base64"), format: "der", type: "pkcs8" });
  return crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).toString("base64");
}
export function backupKeyName(text, now = new Date()) {
  const base = `${PRIV}_OLD_${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}`;
  let name = base;
  for (let i = 2; new RegExp(`^${name}=`, "m").test(text); i++) name = `${base}_${i}`;
  return name;
}

/** Ubah isi .env; kembalikan { text, publicKeyB64, created }. Tidak pernah mengembalikan kunci privat ke pemanggil luar. */
export function applyKeys(text, { rotate = false } = {}) {
  const cur = text.match(new RegExp(`^${PRIV}=(.+)$`, "m"))?.[1]?.trim();
  if (cur && !rotate) return { text, publicKeyB64: publicFromPrivB64(cur), created: false };
  const { publicKeyB64, privateKeyB64 } = generateKeyPair();
  let next = text;
  if (cur && rotate) next = upsertEnv(next, backupKeyName(next), cur);
  next = upsertEnv(next, PRIV, privateKeyB64);
  return { text: next, publicKeyB64, created: true };
}

function main() {
  const envPath = path.resolve(process.argv.find((a) => a.startsWith("--env="))?.slice(6) || ".env");
  const rotate = process.argv.includes("--rotate");
  const before = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const r = applyKeys(before, { rotate });
  if (r.created) {
    fs.writeFileSync(envPath, r.text, { mode: 0o600 });
    try {
      fs.chmodSync(envPath, 0o600);
    } catch {}
    console.log(`✅ Kunci privat ditulis ke ${envPath} (${PRIV}, tidak ditampilkan). Lanjut: pm2 restart skyra-sync --update-env`);
  } else {
    console.log(`${PRIV} sudah ada di .env — tidak diubah.`);
  }
  console.log("");
  console.log("# ── tempel ke Cloudflare Pages → Settings → Variables (Production), lalu deploy ulang ──");
  console.log(`${PUB}=${r.publicKeyB64}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
