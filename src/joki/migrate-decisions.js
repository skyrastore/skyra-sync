// ═══════════════════════════════════════════════════════════
// Joki Tahap A — KEPUTUSAN OWNER untuk data lama yang aneh.
//
// STATUS: DIKONFIRMASI owner 14/12/2026 15:31 WIB (foto yatim tidak dipindah).
// Sebelumnya: confirmedAt = null →
//   dry-run & PGlite boleh memakai usulan ini, tetapi `--commit` ke Supabase
//   DITOLAK sampai owner mengonfirmasi dan confirmedAt diisi.
// Setiap item DIVERIFIKASI terhadap snapshot: kalau data sumber tidak sesuai
// (jumlah baris beda / record ternyata ada), migrasi GAGAL KERAS.
// ═══════════════════════════════════════════════════════════

export const JOKI_DECISIONS = {
  confirmedAt: "2026-12-14T15:31:00+07:00",

  // Bukti foto/catatan di JOKI_PROOF yang Record-nya TIDAK ADA di JOKI_ORDERS
  // maupun Archive_JokiOrders. Payroll lama tidak pernah menghitungnya (payroll
  // berangkat dari JOKI_ORDERS), jadi melewatinya tidak mengubah angka apa pun.
  // Usulan: tidak dimigrasi (tetap ada di sheet lama / laporan JSON).
  //   - JK-SKYR-080526-6I1W: 1 foto CR day 1 (Bayu, 08/05/2026) — order sudah tidak ada.
  //   - JK-TEST-140526-4A5Z: 1 foto + 1 catatan (Bayu, 14/05/2026) — order uji coba.
  skipOrphanProofs: [
    { record: "JK-SKYR-080526-6I1W", rows: 1 },
    { record: "JK-TEST-140526-4A5Z", rows: 2 },
  ],
};
