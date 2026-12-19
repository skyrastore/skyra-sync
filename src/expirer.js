// ═══════════════════════════════════════════════════════════
// Order Expirer
//
// Flips orders stuck in pending_payment for longer than
// ORDER_EXPIRY_HOURS (default 24) to status=expired.
// Releases their voucher reservations so the slot the buyer
// never paid for doesn't count against the voucher's max_uses
// and the buyer can re-use it on a later order.
//
// Fires every ORDER_EXPIRE_POLL_SECONDS (default 300 = 5 min).
// Idempotent — each run filters on status=pending_payment, so
// once a row is flipped it never re-enters the batch.
//
// Fixes skyrastore/skyra-marketplace#12
// ═══════════════════════════════════════════════════════════

import cron from "node-cron";
import { supabase } from "./supabase.js";
import { pushOrderToSheet } from "./sheet-sync.js";
import { recoverStuckWalletOrders, walletSpendState } from "./wallet-recovery.js";
import { cartColumnsReady, hasVoucherClaim, loadCartRows, voucherClaimKey } from "./cart.js";

const EXPIRY_HOURS = Number(process.env.ORDER_EXPIRY_HOURS) || 24;
// iPaymu payment links are created with expired=60 minutes (ipaymu.js),
// so an iPaymu order can never be paid after that. Flip it at 60 min +
// 5 min grace for a late notify, instead of holding it 24h. PayPal /
// Wise stay on EXPIRY_HOURS because admin confirms those manually.
const IPAYMU_EXPIRY_MINUTES = Number(process.env.IPAYMU_EXPIRY_MINUTES) || 65;
// QRIS GoPay (manual): the buyer page counts down 60 minutes. Admin can
// still confirm an expired QRIS GoPay order (late payer) from the panel.
const QRIS_GOPAY_EXPIRY_MINUTES = Number(process.env.QRIS_GOPAY_EXPIRY_MINUTES) || 60;
const POLL_SECONDS = Number(process.env.ORDER_EXPIRE_POLL_SECONDS) || 300;
const BATCH_LIMIT = 50; // cap single-run blast to protect the sheet quota

export async function expireStaleOrders() {
  const cutoff = new Date(Date.now() - EXPIRY_HOURS * 60 * 60 * 1000).toISOString();
  const ipaymuCutoff = new Date(Date.now() - IPAYMU_EXPIRY_MINUTES * 60 * 1000).toISOString();
  const qrisCutoff = new Date(Date.now() - QRIS_GOPAY_EXPIRY_MINUTES * 60 * 1000).toISOString();
  // Keranjang (cart): kolom cart_id hanya diminta bila migrasi 2026121910 sudah di-apply.
  // Cek kolom gagal (DB tidak terbaca) → putaran ini dilewati; dicoba lagi 5 menit lagi.
  let cartReady;
  try {
    cartReady = await cartColumnsReady(supabase);
  } catch (e) {
    console.error("[expirer] dilewati:", e?.message || e);
    return { flipped: 0 };
  }
  const COLS = "id, order_code, user_id, voucher_code, voucher_discount_idr, created_at, payment_method" + (cartReady ? ", cart_id" : "");

  // Fetch first so we can release vouchers + push sheet updates per row.
  // A bulk UPDATE would be faster but loses the per-row side effects.
  const [ipRes, qrisRes, otherRes] = await Promise.all([
    supabase
      .from("orders")
      .select(COLS)
      .eq("status", "pending_payment")
      .eq("payment_method", "ipaymu")
      .lt("created_at", ipaymuCutoff)
      .limit(BATCH_LIMIT),
    supabase
      .from("orders")
      .select(COLS)
      .eq("status", "pending_payment")
      .eq("payment_method", "qris_gopay")
      .lt("created_at", qrisCutoff)
      .limit(BATCH_LIMIT),
    supabase
      .from("orders")
      .select(COLS)
      .eq("status", "pending_payment")
      .lt("created_at", cutoff)
      .limit(BATCH_LIMIT),
  ]);

  const selErr = ipRes.error || qrisRes.error || otherRes.error;
  if (selErr) {
    console.error("[expirer] select failed:", selErr.message);
    return { flipped: 0 };
  }
  const seen = new Set();
  const stale = [...(ipRes.data || []), ...(qrisRes.data || []), ...(otherRes.data || [])].filter((o) => {
    if (seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
  if (stale.length === 0) return { flipped: 0 };

  console.log(`[expirer] flipping ${stale.length} stale order(s) → expired`);
  let flipped = 0;

  for (const order of stale) {
    // Order Saldo yang saldonya SUDAH terpotong (wallet_tx spend) tidak boleh
    // di-expire diam-diam: pembeli sudah bayar. wallet-recovery.js yang
    // menanganinya (tandai paid / peringatan admin). Tanpa potongan → expire
    // seperti biasa; gagal baca → lewati putaran ini.
    // Keranjang: potongan saldo dicatat sekali pada cart_id (= id baris pertama), jadi
    // baris mana pun diperiksa terhadap potongan keranjangnya.
    if (String(order.payment_method || "").toLowerCase() === "wallet") {
      const spend = await walletSpendState(order.cart_id ? { ...order, id: order.cart_id } : order, { supabase });
      if (spend !== "none") {
        console.warn(`[expirer] ${order.order_code} (wallet) dilewati: potongan saldo ${spend === "spent" ? "sudah ada" : "tidak bisa dicek"}`);
        continue;
      }
    }

    // Guarded UPDATE: only flip if the row is still pending_payment.
    // Protects against a race where the webhook / Telegram set_paid
    // ran between the SELECT and here.
    const { data: updated, error: updErr } = await supabase
      .from("orders")
      .update({ status: "expired" })
      // Keranjang: selalu lewat baris PERTAMA (cart_id = id baris pertama) supaya urutan
      // kunci barisnya sama dengan konfirmasi bayar; baris lain ikut lewat trigger DB.
      .eq("id", order.cart_id || order.id)
      .eq("status", "pending_payment")
      // Match telegram.js pattern: return every column so pushOrderToSheet
      // gets the full shape it expects. An explicit column list bit us
      // once by naming a column that doesn't exist (orders.ipaymu_channel) —
      // PostgREST rejects the whole request, and nothing flips.
      .select()
      .maybeSingle();

    if (updErr) {
      console.error(`[expirer] update failed for ${order.order_code}:`, updErr.message);
      continue;
    }
    if (!updated) {
      // Row slipped out of pending_payment between SELECT and UPDATE —
      // skip voucher release, nothing to do here.
      continue;
    }

    flipped++;

    // Release the per-user voucher reservation so the buyer can try
    // again later with the same code, and the slot doesn't count
    // toward max_uses. Skip for VIP (voucher_discount_idr=0 with
    // voucher_code set is the marker) because VIP never reserves
    // per-user anyway.
    // Keranjang: satu reservasi untuk seluruh keranjang (kunci = cart_id). Baris pertama
    // yang di-expire di sini melepasnya; baris lain ikut expired lewat trigger DB dan
    // dilewati di putaran loop berikutnya (update-nya tidak mengenai apa-apa).
    if (order.user_id && hasVoucherClaim(order)) {
      const { error: relErr } = await supabase
        .from("vouchers_claimed")
        .update({ used_at: null, used_order_id: null })
        .eq("user_id", order.user_id)
        .eq("voucher_code", order.voucher_code)
        .eq("used_order_id", voucherClaimKey(order));
      if (relErr) {
        console.error(
          `[expirer] voucher release failed for ${order.order_code}:`,
          relErr.message,
        );
      }
    }

    // Push the expired status to the sheet so ORDER WEB stops showing
    // the row as pending in reports. pushOrderToSheet is idempotent on
    // order_code and flips existing rows in place.
    try {
      await pushOrderToSheet(updated);
    } catch (e) {
      console.error(
        `[expirer] sheet push failed for ${order.order_code}:`,
        e?.message || e,
      );
    }

    // Keranjang: baris lain sudah ikut expired (trigger orders_cart_cascade) → kirim
    // status mereka ke Sheet juga, karena loop ini tidak akan memprosesnya lagi.
    if (updated.cart_id) {
      const siblings = (await loadCartRows(supabase, updated.cart_id)) || [];
      for (const row of siblings) {
        if (row.id === updated.id || row.status !== "expired") continue;
        flipped++;
        try {
          await pushOrderToSheet(row);
        } catch (e) {
          console.error(`[expirer] sheet push failed for ${row.order_code}:`, e?.message || e);
        }
      }
    }
  }

  return { flipped };
}

export function startExpirer() {
  // node-cron syntax: "*/5 * * * *" for 5-min default. We translate the
  // ORDER_EXPIRE_POLL_SECONDS env into minutes rounded UP, with a floor
  // of 1 min so a misconfigured env never busy-loops the DB.
  const minutes = Math.max(1, Math.ceil(POLL_SECONDS / 60));
  const schedule = `*/${minutes} * * * *`;
  console.log(`⏳ Expirer schedule: ${schedule} · cutoff: ${EXPIRY_HOURS}h (iPaymu ${IPAYMU_EXPIRY_MINUTES}m)`);

  cron.schedule(schedule, () => {
    // Pulihkan dulu order Saldo yang macet (saldo terpotong, status masih
    // pending_payment), baru jalankan expirer.
    recoverStuckWalletOrders()
      .catch((e) => console.error("[expirer] wallet recovery failed:", e?.message || e))
      .then(() => expireStaleOrders())
      .catch((e) => console.error("[expirer] run failed:", e?.message || e));
  });

  // Fire once on boot so a long VPS downtime doesn't hold orders in
  // pending_payment past their expiry for an extra 5 min.
  recoverStuckWalletOrders()
    .catch((e) => console.error("[expirer] initial wallet recovery failed:", e?.message || e))
    .then(() => expireStaleOrders())
    .catch((e) => console.error("[expirer] initial run failed:", e?.message || e));
}
