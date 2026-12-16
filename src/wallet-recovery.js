// ═══════════════════════════════════════════════════════════
// Pemulihan order Saldo (wallet) yang macet — audit 16/12/2026.
//
// Checkout saldo di web (/api/orders/create):
//   1. insert order pending_payment (payment_method = wallet)
//   2. apply_wallet_tx 'spend' (related_order_id = id order)
//   3. update order → paid
// Kalau request web mati setelah langkah 2, saldo pembeli sudah terpotong
// tapi order tetap pending_payment: poller tidak mengumumkannya dan expirer
// dulu meng-expire-kannya setelah 24 jam TANPA refund.
//
// Modul ini (dipanggil dari expirer, tiap 5 menit):
//   - mencari order wallet pending_payment berumur > 5 menit yang PUNYA
//     wallet_tx 'spend' dengan related_order_id = id order;
//   - mengirim peringatan admin (sekali per order per proses);
//   - menandai order paid lewat pintu yang sama dengan konfirmasi bayar
//     (ORDER_ACTIONS.confirm_paid: guard status, idempoten, audit, notifyPaid,
//     sheet, router Heart/Joki) — payment_method tetap 'wallet';
//   - bila datanya tidak jelas aman (nominal potongan ≠ total, sudah ada
//     refund untuk order itu, potongan ganda, pemilik beda) → HANYA peringatan.
// Order wallet pending TANPA 'spend' tidak disentuh (perilaku lama: expired 24 jam).
// Expirer memakai walletSpendState() supaya order yang saldonya sudah
// terpotong tidak pernah di-expire diam-diam.
// ═══════════════════════════════════════════════════════════

export const WALLET_STUCK_MIN_AGE_MS = 5 * 60 * 1000;
const BATCH_LIMIT = 20;

const fmtIDR = (n) => "Rp" + Number(n || 0).toLocaleString("id-ID");
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

// Sekali per order per proses (pola stuckAlertedOrders di poller.js).
const alerted = new Set();
export function _resetWalletRecoveryForTest() {
  alerted.clear();
}

// ── Keputusan (murni) ───────────────────────────────────────
// order: { id, order_code, user_id, total_idr }
// txs:   baris wallet_tx milik order/pembeli itu ({ tx_type, amount_idr, related_order_id, user_id, description })
//   { action: "none" }                   tidak ada potongan saldo untuk order ini
//   { action: "confirm" }                tepat 1 potongan, nominal = total, belum ada refund
//   { action: "alert_only", reason }     ada potongan tapi tidak jelas aman → manusia yang memutuskan
export function decideWalletRecovery(order, txs) {
  const list = Array.isArray(txs) ? txs : [];
  const spends = list.filter((t) => t.tx_type === "spend" && t.related_order_id === order.id);
  if (spends.length === 0) return { action: "none" };
  const code = String(order.order_code || "");
  const refunded = list.some(
    (t) =>
      /^refund/.test(String(t.tx_type || "")) &&
      (t.related_order_id === order.id || (code && String(t.description || "").includes(code))),
  );
  if (refunded) return { action: "alert_only", reason: "sudah ada refund saldo untuk order ini" };
  if (spends.length > 1) return { action: "alert_only", reason: "saldo terpotong lebih dari sekali" };
  const spend = spends[0];
  if (!order.user_id || (spend.user_id && spend.user_id !== order.user_id)) {
    return { action: "alert_only", reason: "pemilik potongan saldo tidak sama dengan pemilik order" };
  }
  if (Number(spend.amount_idr) !== -Number(order.total_idr)) {
    return { action: "alert_only", reason: `nominal potongan ${fmtIDR(Math.abs(Number(spend.amount_idr) || 0))} tidak sama dengan total order` };
  }
  return { action: "confirm" };
}

// Ambil wallet_tx yang relevan untuk satu order. Return null bila gagal baca.
async function loadWalletTxs(db, order) {
  const { data: spends, error } = await db
    .from("wallet_tx")
    .select("id, user_id, tx_type, amount_idr, description, related_order_id, created_at")
    .eq("related_order_id", order.id)
    .limit(20);
  if (error) {
    console.error(`[wallet-recovery] baca wallet_tx gagal (${order.order_code}):`, error.message);
    return null;
  }
  const rows = spends || [];
  if (!rows.some((t) => t.tx_type === "spend")) return rows;
  // Refund otomatis web ditulis TANPA related_order_id (deskripsi memuat kode order).
  if (order.user_id) {
    const { data: refunds, error: refErr } = await db
      .from("wallet_tx")
      .select("id, user_id, tx_type, amount_idr, description, related_order_id, created_at")
      .eq("user_id", order.user_id)
      .in("tx_type", ["refund", "refund_wallet"])
      .gte("created_at", order.created_at)
      .limit(100);
    if (refErr) {
      console.error(`[wallet-recovery] baca refund gagal (${order.order_code}):`, refErr.message);
      return null;
    }
    const seen = new Set(rows.map((t) => t.id));
    for (const t of refunds || []) if (!seen.has(t.id)) rows.push(t);
  }
  return rows;
}

// Untuk expirer: "spent" = saldo sudah terpotong untuk order ini (JANGAN expire),
// "none" = tidak ada potongan (boleh expire seperti biasa), "unknown" = gagal baca
// (lewati putaran ini, coba lagi berikutnya).
export async function walletSpendState(order, deps = {}) {
  const db = deps.supabase || (await import("./supabase.js")).supabase;
  try {
    const txs = await loadWalletTxs(db, order);
    if (txs === null) return "unknown";
    return txs.some((t) => t.tx_type === "spend" && t.related_order_id === order.id) ? "spent" : "none";
  } catch (e) {
    console.error(`[wallet-recovery] cek potongan gagal (${order.order_code}):`, e?.message || e);
    return "unknown";
  }
}

// deps (opsional, untuk tes): { supabase, confirmPaid(id, extra, actor), notifyAdmin(text, extra, meta), now }
export async function recoverStuckWalletOrders(deps = {}) {
  const db = deps.supabase || (await import("./supabase.js")).supabase;
  const confirmPaid =
    deps.confirmPaid ||
    (async (id, extra, actor) => (await import("./order-actions.js")).ORDER_ACTIONS.confirm_paid(id, extra, actor));
  const notifyAdmin = deps.notifyAdmin || (async (...a) => (await import("./telegram.js")).notifyAdmin(...a));
  const now = deps.now || Date.now();
  const out = { checked: 0, confirmed: 0, alertOnly: 0 };

  const cutoff = new Date(now - WALLET_STUCK_MIN_AGE_MS).toISOString();
  const { data: rows, error } = await db
    .from("orders")
    .select("id, order_code, user_id, total_idr, created_at, status, payment_method")
    .eq("status", "pending_payment")
    .eq("payment_method", "wallet")
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(BATCH_LIMIT);
  if (error) {
    console.error("[wallet-recovery] select gagal:", error.message);
    return out;
  }

  for (const order of rows || []) {
    out.checked++;
    const txs = await loadWalletTxs(db, order);
    if (txs === null) continue;
    const decision = decideWalletRecovery(order, txs);
    if (decision.action === "none") continue;

    const head = `⚠️ Saldo terpotong tapi order masih menunggu bayar: <code>${esc(order.order_code)}</code> (${fmtIDR(order.total_idr)}).`;
    let tail;
    if (decision.action === "confirm") {
      let result = null;
      try {
        result = await confirmPaid(
          order.id,
          { keep_payment_method: true },
          { user_id: null, label: "auto-wallet", source: "wallet_recovery" },
        );
      } catch (e) {
        result = { ok: false, message: e?.message || String(e) };
      }
      if (result?.ok) {
        out.confirmed++;
        console.log(`[wallet-recovery] ${order.order_code} ditandai paid (saldo sudah terpotong)`);
        tail = "Order otomatis ditandai sudah dibayar (Saldo) dan diproses seperti biasa.";
      } else {
        out.alertOnly++;
        console.warn(`[wallet-recovery] ${order.order_code} gagal ditandai paid:`, result?.message || "error");
        tail = `Gagal ditandai sudah dibayar otomatis (${esc(result?.message || "error")}) — cek manual: konfirmasi bayar dari panel admin atau kembalikan saldo pembeli. Order tidak akan di-expire otomatis.`;
      }
    } else {
      out.alertOnly++;
      console.warn(`[wallet-recovery] ${order.order_code} hanya peringatan: ${decision.reason}`);
      tail = `TIDAK ditandai otomatis (${esc(decision.reason)}) — cek manual di panel admin. Order tidak akan di-expire otomatis.`;
    }

    if (alerted.has(order.id)) continue;
    alerted.add(order.id);
    try {
      await notifyAdmin(`${head} ${tail}`, {}, { kind: "wallet_stuck", level: "important", orderCode: order.order_code });
    } catch (e) {
      alerted.delete(order.id);
      console.warn("[wallet-recovery] notifyAdmin gagal:", e?.message || e);
    }
  }
  return out;
}
