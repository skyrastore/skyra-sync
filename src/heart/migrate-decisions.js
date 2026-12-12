// ═══════════════════════════════════════════════════════════
// Heart Tahap D — KEPUTUSAN OWNER untuk migrasi data lama.
// Dikonfirmasi owner (Hera) 12/12/2026. Dipakai skrip migrasi sebagai
// default (scripts/heart-migrate.mjs); setiap item DIVERIFIKASI terhadap
// snapshot — kalau data sumber tidak sesuai harapan, migrasi GAGAL KERAS
// (keputusan dibuat atas data tertentu, jangan diterapkan diam-diam ke data lain).
// ═══════════════════════════════════════════════════════════

export const OWNER_DECISIONS = {
  confirmedAt: "2026-12-12",

  // 1) Gaji November 2026 sudah dibayar owner di luar sistem lama (lupa ditandai).
  //    → dibuat penyesuaian 'payment' sebesar total bulan itu; tanggal bayar tidak
  //    diketahui (paid_at rekap = null). Nominal harus persis sama dengan payroll lama.
  payrollPaid: [
    { worker: "John", month: "2026-11", amount_idr: 3162197 },
    { worker: "Sasa", month: "2026-11", amount_idr: 791016 },
  ],

  // 2) Order yang angka terkirimnya dikonfirmasi owner/worker.
  //    SOYA-121226-86C9: order 200 heart, benar-benar terkirim 100. Worker (Sasa)
  //    kepencet 2x lalu mengoreksi salah satunya jadi 0 (log: Delivered 100,
  //    Partial Received (was 100) → 0, Adjustment −100). Per 12/12: sent 100 dari
  //    200, masih berjalan, Σkiriman 100 (upah 100 heart). Order ini MASIH berjalan
  //    sampai cutover, jadi yang dikunci: qty 200, sent ≥ 100 (angka saat konfirmasi),
  //    dan sent antrean = Σkiriman (tidak boleh ada selisih/offset → koreksi dobel
  //    benar-benar netral). Kalau tidak cocok → gagal keras, cek ulang dengan Sasa.
  confirmedSent: [{ record: "SOYA-121226-86C9", qty: 200, min_sent: 100, sent_equals_deliveries: true }],

  // 3) Order yatim (dihapus dari MASTER_ORDERS tapi punya kiriman bergaji) yang
  //    disetujui dijadikan placeholder batal (tidak masuk omzet / antrean worker).
  //    Order yatim LAIN yang muncul di snapshot berikutnya → gagal keras (perlu keputusan).
  approvedOrphans: [{ record: "HIRA-240326-P9JH", logs: 13 }],
};
