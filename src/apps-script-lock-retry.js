// Apps Script LPH memakai script lock. Saat aksi LPH lain (pricelist, ORDER WEB, HEART WEB,
// JOKI WEB …) sedang memegang kunci, Apps Script menjawab
// "Exception: Batas waktu penguncian habis" (lock timeout). Itu sementara: coba lagi
// dalam run yang sama dengan jeda 20–40 detik (acak), maksimal 2 kali. Error lain
// langsung diteruskan. Pemanggil baru mencatat error setelah percobaan terakhir gagal.

export const LOCK_TIMEOUT_RE = /batas waktu penguncian|lock timeout|timed out waiting for (the )?lock|could not obtain lock/i;
export const isLockTimeout = (msg) => LOCK_TIMEOUT_RE.test(String(msg || ""));

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const lockBackoffMs = (rand = Math.random) => 20_000 + Math.floor(rand() * 20_000);

/**
 * call() → JSON jawaban Apps Script ({ error? , ... }). Diulang bila error = lock timeout.
 * Mengembalikan jawaban terakhir (bisa masih berisi error) + jumlah retry.
 */
export async function callWithLockRetry(call, { retries = 2, sleep = defaultSleep, rand = Math.random, label = "apps-script" } = {}) {
  let data;
  for (let attempt = 0; ; attempt++) {
    data = await call();
    if (!data?.error || !isLockTimeout(data.error) || attempt >= retries) return { data, retried: attempt };
    const wait = lockBackoffMs(rand);
    console.warn(`[${label}] Apps Script terkunci (percobaan ${attempt + 1}/${retries + 1}) — coba lagi dalam ${Math.round(wait / 1000)} dtk`);
    await sleep(wait);
  }
}
