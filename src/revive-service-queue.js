import { supabase } from "./supabase.js";

// Order Heart/Joki yang dibatalkan pembeli/admin (atau kedaluwarsa) lalu TETAP dibayar
// lewat link iPaymu yang masih terbuka: status order hidup lagi jadi "paid", antrean
// layanannya juga harus kembali "waiting" supaya router memberi worker (kalau tidak,
// order dibayar tapi menggantung tanpa worker). Hanya baris yang memang "cancelled".
// Dipakai juga oleh confirm_paid (order batal-oleh-pembeli / kedaluwarsa yang dibayar
// belakangan). Joki: jadwal hapus kredensial (purge_after, dipasang saat order batal)
// dibatalkan supaya kredensial tidak terhapus saat order dikerjakan; yang sudah
// terlanjur dihapus (purged_at terisi) tidak disentuh.
// Mengembalikan { revived: [tabel…], failed: [tabel…] }. "failed" = update antrean error
// (bukan "tidak ada baris cancelled") → pemanggil di jalur uang WAJIB memberi tahu owner,
// karena order sudah "paid" tapi antreannya masih batal (router tidak akan memberi worker).
export async function reviveServiceQueue(orderId, db = supabase) {
  const out = { revived: [], failed: [] };
  for (const table of ["heart_orders", "jsky_orders"]) {
    try {
      const { data, error } = await db.from(table).update({ queue_status: "waiting" }).eq("order_id", orderId).eq("queue_status", "cancelled").select("order_id");
      if (error) {
        console.warn(`[revive] ${table}:`, error.message);
        out.failed.push(table);
      } else if (data?.length) {
        out.revived.push(table);
        console.log(`[revive] ${table} ${orderId}: cancelled → waiting (dibayar setelah batal)`);
        if (table === "jsky_orders") {
          const { error: ce } = await db.from("jsky_credentials").update({ purge_after: null }).eq("order_id", orderId).is("purged_at", null);
          if (ce) console.warn("[revive] jsky_credentials purge_after:", ce.message);
        }
      }
    } catch (e) {
      console.warn(`[revive] ${table}:`, e?.message || e);
      out.failed.push(table);
    }
  }
  return out;
}
