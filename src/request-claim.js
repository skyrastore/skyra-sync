// ═══════════════════════════════════════════════════════════
// Idempotensi aksi uang dari panel (ubah saldo pengguna, entri payroll worker).
// Panel mengirim request_id (UUID per dialog, dipakai ulang saat mengulang setelah gagal/timeout).
// Klaim = insert ke admin_request_claims (PK request_id): hanya satu permintaan yang lolos,
// pengulangan mendapat hasil pertama ("sudah diproses") dan TIDAK dijalankan lagi.
// Isi formulir ikut dicatat (sidik isi = hash, disimpan di dalam result jsonb bersama hasilnya):
// id sama + isi sama  → "sudah diproses" + apa persisnya yang tersimpan pertama kali;
// id sama + isi BEDA  → ditolak dengan pesan jelas (yang tersimpan = isian awal), tidak dijalankan.
// Tabel belum ada (migrasi 2026121602 belum di-apply) / panel lama tanpa request_id →
// aksi tetap jalan seperti sebelumnya, hanya tanpa pengaman dobel.
// ═══════════════════════════════════════════════════════════

import { createHash } from "node:crypto";

const TABLE = "admin_request_claims";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DUP_PREFIX = "Sudah diproses sebelumnya — tidak dicatat dua kali.";
export const DUP_SAVED_LABEL = "Yang tersimpan:";
// Id yang sama dikirim lagi dengan isi formulir yang sudah diubah (panel lama / tab lain).
export const dupChangedMsg = (saved) =>
  `Isian yang baru TIDAK disimpan. Kiriman sebelumnya dari formulir ini sudah tersimpan dengan isian awal${saved ? `: ${saved}` : ""}. Cek dulu daftarnya — kalau memang perlu entri lain, tutup formulir ini lalu isi ulang.`;
export const DUP_UNKNOWN_MSG = "Permintaan ini sudah pernah dikirim, tapi hasilnya belum tercatat. Muat ulang dan cek dulu datanya sebelum mengulang — kalau memang belum masuk, tutup lalu isi ulang formulirnya.";

const isDuplicateErr = (e) => e?.code === "23505" || /duplicate key|unique constraint/i.test(String(e?.message || ""));

// Sidik isi formulir: urutan kunci tidak berpengaruh, nilai dibandingkan sebagai teks yang dirapikan.
export function fingerprint(fields) {
  if (!fields || typeof fields !== "object") return null;
  const norm = Object.keys(fields).sort().map((k) => [k, fields[k] == null ? "" : String(fields[k]).trim()]);
  return createHash("sha256").update(JSON.stringify(norm)).digest("hex").slice(0, 32);
}

// null = tidak dikirim; false = dikirim tapi bukan UUID; string = id (huruf kecil).
export function parseRequestId(v) {
  if (v == null || v === "") return null;
  return UUID_RE.test(String(v)) ? String(v).toLowerCase() : false;
}

// → { state: "none" }                    tanpa pengaman (tanpa id / tabel belum ada / DB klaim error)
//   { state: "fresh" }                   klaim didapat → jalankan aksi, lalu finishClaim / releaseClaim
//   { state: "duplicate", reply }        sudah pernah → kembalikan reply apa adanya, JANGAN jalankan aksi
// fp = sidik isi permintaan INI (null = pemanggil tidak mengirim → tanpa pembandingan isi).
export async function claimRequest(db, requestId, action, fp = null) {
  if (!requestId) return { state: "none" };
  try {
    const { error } = await db.from(TABLE).insert({ request_id: requestId, action: String(action).slice(0, 60) });
    if (!error) return { state: "fresh" };
    if (!isDuplicateErr(error)) {
      console.warn(`[claim] ${action}: klaim dilewati (${error.code || ""} ${String(error.message).slice(0, 120)})`);
      return { state: "none" };
    }
    const { data: prev } = await db.from(TABLE).select("action, result").eq("request_id", requestId).maybeSingle();
    const res = prev?.result;
    if (prev?.action === String(action).slice(0, 60) && res && typeof res === "object" && res.ok === true) {
      // Isi berbeda dari yang tersimpan → jangan mengaku "sudah diproses" untuk isian baru.
      // Klaim lama tanpa sidik (sebelum versi ini) tidak bisa dibandingkan → dijawab seperti dulu.
      if (fp && res.fp && res.fp !== fp) {
        return { state: "duplicate", reply: { status: 409, ok: false, message: dupChangedMsg(res.message), data: { duplicate: true, changed: true } } };
      }
      return {
        state: "duplicate",
        reply: { status: 200, ok: true, message: `${DUP_PREFIX}${res.message ? ` ${DUP_SAVED_LABEL} ${res.message}` : ""}`, data: { ...(res.data && typeof res.data === "object" ? res.data : {}), duplicate: true } },
      };
    }
    // Klaim ada tapi hasil belum tercatat (masih berjalan, atau proses putus di tengah): jangan
    // mengaku berhasil dan jangan jalankan lagi — admin harus cek data nyata dulu.
    return { state: "duplicate", reply: { status: 409, ok: false, message: DUP_UNKNOWN_MSG } };
  } catch (e) {
    console.warn(`[claim] ${action}: klaim dilewati (${e?.message || e})`);
    return { state: "none" };
  }
}

// Simpan hasil sukses supaya pengulangan mendapat jawaban yang sama.
export async function finishClaim(db, requestId, reply, fp = null) {
  if (!requestId) return;
  try {
    const { error } = await db.from(TABLE).update({ result: { ok: true, message: reply?.message ?? null, data: reply?.data ?? null, ...(fp ? { fp } : {}) }, done_at: new Date().toISOString() }).eq("request_id", requestId);
    if (error) console.warn("[claim] simpan hasil gagal:", error.message);
  } catch (e) {
    console.warn("[claim] simpan hasil gagal:", e?.message || e);
  }
}

// Aksi PASTI tidak terjadi (ditolak validasi / DB menolak) → lepas klaim supaya bisa diulang.
export async function releaseClaim(db, requestId) {
  if (!requestId) return;
  try {
    const { error } = await db.from(TABLE).delete().eq("request_id", requestId).is("result", null);
    if (error) console.warn("[claim] lepas klaim gagal:", error.message);
  } catch (e) {
    console.warn("[claim] lepas klaim gagal:", e?.message || e);
  }
}

// Galat dari supabase-js TANPA kode SQLSTATE/PostgREST = jaringan putus/timeout: hasil di DB tidak diketahui.
export const outcomeUnknown = (error) => !!error && !error.code;

// Bungkus satu aksi tulis. run() → reply { status, ok, message, data? }.
// reply.uncertain = true (gagal tapi hasil di DB tidak pasti) → klaim DITAHAN supaya tidak dobel.
// fields (opsional) = isi formulir yang sudah divalidasi; dipakai untuk mengenali "id sama, isi beda".
export async function withRequestClaim(db, rawId, action, run, fields = null) {
  const id = parseRequestId(rawId);
  if (id === false) return { status: 400, ok: false, message: "request_id tidak valid" };
  const fp = fingerprint(fields);
  const c = await claimRequest(db, id, action, fp);
  if (c.state === "duplicate") return c.reply;
  const claimed = c.state === "fresh" ? id : null;
  // run() melempar galat = hasil tidak pasti → klaim sengaja tidak dilepas.
  const { uncertain, ...reply } = (await run()) || {};
  if (reply.ok) await finishClaim(db, claimed, reply, fp);
  else if (!uncertain) await releaseClaim(db, claimed);
  return reply;
}
