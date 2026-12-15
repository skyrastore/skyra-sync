import { supabase } from "./supabase.js";

// Order Heart/Joki yang dibatalkan pembeli/admin (atau kedaluwarsa) lalu TETAP dibayar
// lewat link iPaymu yang masih terbuka: status order hidup lagi jadi "paid", antrean
// layanannya juga harus kembali "waiting" supaya router memberi worker (kalau tidak,
// order dibayar tapi menggantung tanpa worker). Hanya baris yang memang "cancelled".
export async function reviveServiceQueue(orderId, db = supabase) {
  for (const table of ["heart_orders", "jsky_orders"]) {
    try {
      const { data, error } = await db.from(table).update({ queue_status: "waiting" }).eq("order_id", orderId).eq("queue_status", "cancelled").select("order_id");
      if (error) console.warn(`[ipaymu/notify] revive ${table}:`, error.message);
      else if (data?.length) console.log(`[ipaymu/notify] ${table} ${orderId}: cancelled → waiting (dibayar setelah batal)`);
    } catch (e) {
      console.warn(`[ipaymu/notify] revive ${table}:`, e?.message || e);
    }
  }
}
