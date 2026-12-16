// ═══════════════════════════════════════════════════════════
// Mode admin di panel worker ("Buka panel" dari admin, ?as=<worker_id>).
//
// Administrator boleh MENJALANKAN aksi worker atas nama worker itu (kirim heart,
// unggah bukti, ubah status kerja, …). Aturannya:
//  - Pemanggil dicek ulang di VPS: user_roles.role = administrator.
//  - Worker sasaran harus ada dan berstatus 'active' untuk aksi tulis
//    (resigning / nonaktif = hanya lihat, sama seperti untuk worker sendiri).
//  - Mode bayangan tetap menolak semua aksi tulis (dicek lebih dulu di api.js).
//  - Pekerjaan dicatat pada worker sasaran (worker_id) → upah worker itu, persis
//    seperti bila worker mengerjakannya sendiri.
//  - Audit: admin_user_id = admin, admin_label & after memuat penanda "atas nama".
// ═══════════════════════════════════════════════════════════

const cleanLabel = (v) => String(v ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 120);

/** Actor untuk aksi tulis admin atas nama worker. */
export function onBehalfActor(adminUserId, adminLabel, worker) {
  const who = cleanLabel(adminLabel) || "panel";
  return {
    user_id: adminUserId,
    label: `admin:${who} a.n. worker:${worker.name}`,
    on_behalf: { worker_id: worker.id, worker: worker.name },
  };
}

/** Sisipkan penanda "atas nama worker" ke kolom after audit (actor biasa → tidak diubah). */
export function withOnBehalf(after, actor) {
  const ob = actor?.on_behalf;
  if (!ob) return after ?? null;
  return { ...(after && typeof after === "object" && !Array.isArray(after) ? after : {}), atas_nama_worker: ob.worker, atas_nama_worker_id: ob.worker_id, oleh_admin: true };
}

/** Alasan aksi tulis mode admin ditolak karena status worker (null = boleh). */
export function actAsStatusRefusal(worker) {
  if (worker?.status === "resigning") return "Akun worker resigning — hanya bisa dilihat, tidak bisa beraksi.";
  if (worker?.status !== "active") return "Akun worker nonaktif — hanya bisa dilihat.";
  return null;
}

export const ACT_AS_BLOCKED_MSG = "Mode admin: aksi ini tidak tersedia dari panel worker.";
