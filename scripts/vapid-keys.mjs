// Jalankan SEKALI di VPS:  node scripts/vapid-keys.mjs
// Menampilkan baris env untuk notif HP admin. Salin sendiri ke .env VPS
// (3 baris VAPID_*) dan NEXT_PUBLIC_VAPID_PUBLIC_KEY ke Cloudflare Pages.
// Kunci PRIVAT jangan dibagikan ke siapa pun (termasuk chat).
import webpush from "web-push";

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
console.log("# ── tempel ke .env VPS (skyra-sync) ──");
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log("VAPID_SUBJECT=mailto:seinaaru@gmail.com");
console.log("");
console.log("# ── tempel ke Cloudflare Pages → Settings → Variables (Production) ──");
console.log(`NEXT_PUBLIC_VAPID_PUBLIC_KEY=${publicKey}`);
