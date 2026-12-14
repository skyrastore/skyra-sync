// Jalankan SEKALI di VPS (folder skyra-sync):  node scripts/joki-cred-keys.mjs
// Membuat pasangan kunci RSA-OAEP-3072 untuk kredensial akun pembeli Joki (DESIGN Joki §3).
//  - Kunci PRIVAT langsung ditulis ke .env (JOKI_CRED_PRIVKEY=...) dan TIDAK ditampilkan.
//  - Yang dicetak hanya kunci PUBLIK → salin ke Cloudflare Pages (NEXT_PUBLIC_JOKI_CRED_PUBKEY).
// Menolak menimpa kunci yang sudah ada (kredensial lama tidak akan bisa dibuka lagi).
// Ganti kunci dengan sengaja: node scripts/joki-cred-keys.mjs --rotate (kunci lama dicadangkan
// ke .env sebagai JOKI_CRED_PRIVKEY_OLD_<yyyymmddThhmmss>, tetap tidak ditampilkan; VPS tetap bisa
// membuka kredensial lama dengan kunci cadangan itu).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { generateKeyPair } from "../src/joki/cred.js";

const envPath = path.resolve(process.argv.find((a) => a.startsWith("--env="))?.slice(6) || ".env");
const rotate = process.argv.includes("--rotate");

export function upsertEnv(text, key, value) {
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(text)) return text.replace(re, line);
  return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`;
}

export function publicFromPrivB64(privB64) {
  const priv = crypto.createPrivateKey({ key: Buffer.from(privB64, "base64"), format: "der", type: "pkcs8" });
  return crypto.createPublicKey(priv).export({ format: "der", type: "spki" }).toString("base64");
}

/** Nama cadangan unik sampai detik (UTC), tidak pernah menimpa cadangan lain. */
export function backupKeyName(text, now = new Date()) {
  const base = `JOKI_CRED_PRIVKEY_OLD_${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}`;
  let name = base;
  for (let i = 2; new RegExp(`^${name}=`, "m").test(text); i++) name = `${base}_${i}`;
  return name;
}

function main() {
  let text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const cur = text.match(/^JOKI_CRED_PRIVKEY=(.+)$/m)?.[1]?.trim();
  if (cur && !rotate) {
    console.log("JOKI_CRED_PRIVKEY sudah ada di .env — tidak diubah.");
    console.log("Kunci PUBLIK yang cocok (tempel ke Cloudflare Pages → Production):");
    console.log(`NEXT_PUBLIC_JOKI_CRED_PUBKEY=${publicFromPrivB64(cur)}`);
    return;
  }
  const { publicKeyB64, privateKeyB64 } = generateKeyPair();
  if (cur && rotate) text = upsertEnv(text, backupKeyName(text), cur);
  text = upsertEnv(text, "JOKI_CRED_PRIVKEY", privateKeyB64);
  fs.writeFileSync(envPath, text, { mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {}
  console.log(`✅ Kunci privat ditulis ke ${envPath} (JOKI_CRED_PRIVKEY, tidak ditampilkan). Restart: pm2 restart skyra-sync`);
  console.log("");
  console.log("# ── tempel ke Cloudflare Pages → Settings → Variables (Production) ──");
  console.log(`NEXT_PUBLIC_JOKI_CRED_PUBKEY=${publicKeyB64}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
