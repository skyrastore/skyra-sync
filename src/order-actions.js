// ═══════════════════════════════════════════════════════════
// Order actions for the admin panel (POST /admin/action, see admin-api.js).
//
// Each action mirrors the matching Telegram callback branch in telegram.js
// (same status guards, same DB writes, same side effects: Telegram card
// re-render, pushOrderToSheet, stock poke, voucher usage). The Telegram
// handler itself is left untouched on purpose so its button behaviour
// cannot drift.
// Logika guard harus sama dengan src/telegram.js (handleCallback);
// refactor bersama direncanakan.
//
// Signature: async (id, extra, actor) => { status, ok, message, order?, data? }
//   status 200 = done, 409 = guard refused (status changed / not allowed),
//   404 = not found, 400 = bad input. actor = { user_id, label }.
// Every successful mutation writes one admin_audit_log row (source 'panel').
// ═══════════════════════════════════════════════════════════

import { kickHeartRouter, isHeartOrder } from "./heart/hooks.js";
import { isJokiOrder, jokiConfirmBlocked, kickJokiRouter, JOKI_ONLY_MSG, JOKI_PRODUCT_MSG, JOKI_SUPPLIER } from "./joki/hooks.js";
import { supabase } from "./supabase.js";
import { reclaimVoucherOnRevive, releaseVoucherClaim } from "./voucher-claims.js";
import { hasVoucherClaim, loadCartRows } from "./cart.js";
import { buyerCancelledUnpaid } from "./buyer-cancelled.js";
import { reviveServiceQueue } from "./revive-service-queue.js";
import { recordAlert } from "./admin-alerts.js";
import { recheckUniPlayOrder } from "./fulfill.js";
import { pushOrderToSheet, fetchGifters, pokeStockRecompute } from "./sheet-sync.js";
import { isManualOrder, isLegacyManual, isLegacyNoRef, isLegacyWithRef } from "./manual-order.js";
import {
  notifyPaid as tgNotifyPaid,
  notifyFulfilled as tgNotifyFulfilled,
  notifyFailed as tgNotifyFailed,
  notifyRefunded as tgNotifyRefunded,
  notifyAdmin,
  renderCancelledCard as tgRenderCancelledCard,
  renderProcessingCard as tgRenderProcessingCard,
  buildInvoiceWaUrl,
  keepsPaymentMethodOnConfirm,
  refundBreakdown,
} from "./telegram.js";
import { refundMethodBlock, refundModeBlock, isPaypalRefund, paypalRefundUsd, fmtUsd } from "./money.js";
import { isSharingMember } from "./sharing.js";
import { preorderDueBlock, sharingRefundBlock } from "./order-guards.js";

// Order manual (panel): tanpa kartu/notif Telegram dan tanpa notif HP
// (keputusan owner 13/12). pushOrderToSheet tetap dipanggil — ia
// mengalihkan order manual ke ORDER BY MANUAL, bukan ORDER WEB.
const skipManual = (fn) => (o, ...rest) => (isManualOrder(o) ? Promise.resolve({ skipped: "manual" }) : fn(o, ...rest));
const notifyPaid = skipManual(tgNotifyPaid);
const notifyFulfilled = skipManual(tgNotifyFulfilled);
const notifyFailed = skipManual(tgNotifyFailed);
const notifyRefunded = skipManual(tgNotifyRefunded);
const renderCancelledCard = skipManual(tgRenderCancelledCard);
const renderProcessingCard = skipManual(tgRenderProcessingCard);

// Order manual lama hasil impor Sheet (origin 'sheet'):
//   - tanpa ID ORDER (LEGACY-…) → hanya tampilan;
//   - dengan ID ORDER → boleh diproses; aksi pertama menandai
//     manual_meta.adopted_at supaya impor 30 menit tidak menimpanya lagi.
export const LEGACY_MSG = "Order lama tanpa ID ORDER — hanya tampilan";
export async function legacyGuard(action, id) {
  if (action === "set_product_hidden") return null;
  const cur = await load(id);
  if (!cur || !isLegacyManual(cur)) return null;
  if (isLegacyNoRef(cur)) return refuse(LEGACY_MSG);
  if (isLegacyWithRef(cur) && !cur.manual_meta?.adopted_at) {
    const meta = { ...(cur.manual_meta || {}), adopted_at: new Date().toISOString() };
    await supabase.from("orders").update({ manual_meta: meta }).eq("id", id).eq("order_source", "manual");
  }
  return null;
}

// Order Heart diselesaikan lewat menu Heart (modul src/heart), bukan aksi
// umum DONE/FAILED/Retry/Proses/Refund — supaya heart_orders, payroll, dan
// pembukuan tidak tidak sinkron.
export const HEART_ONLY_MSG = "Selesaikan lewat menu Heart";
const refuseHeart = () => ({ status: 409, ok: false, message: HEART_ONLY_MSG });
const refuseJoki = () => ({ status: 409, ok: false, message: JOKI_ONLY_MSG });

const ok = (message, order, data) => ({ status: 200, ok: true, message, order: slim(order), data });
const refuse = (message, status = 409) => ({ status, ok: false, message });

function slim(o) {
  if (!o) return undefined;
  return {
    id: o.id,
    order_code: o.order_code,
    status: o.status,
    gifter: o.custom_data?.gifter_code || null,
    friend_added_at: o.friend_added_at || null,
    scheduled_send_at: o.scheduled_send_at || null,
    refunded_at: o.refunded_at || null,
  };
}

function snap(o) {
  if (!o) return null;
  return {
    status: o.status,
    gifter: o.custom_data?.gifter_code || null,
    friend_added_at: o.friend_added_at || null,
    scheduled_send_at: o.scheduled_send_at || null,
    refunded_at: o.refunded_at || null,
    addon_joki_at: o.custom_data?.addon_joki_at || null,
  };
}

async function audit(actor, action, orderId, before, after) {
  try {
    const { error } = await supabase.from("admin_audit_log").insert({
      admin_user_id: actor?.user_id || null,
      // admin_label is NOT NULL in the table.
      admin_label: actor?.label || "panel",
      source: actor?.source || "panel",
      action,
      order_id: orderId || null,
      before: before ?? null,
      after: after ?? null,
    });
    if (error) console.warn(`[admin] audit log failed (${action}):`, error.message);
  } catch (e) {
    console.warn(`[admin] audit log failed (${action}):`, e?.message || e);
  }
}

async function load(id) {
  const { data } = await supabase.from("orders").select("*").eq("id", id).maybeSingle();
  return data || null;
}

// Side effects (Telegram card, sheet push, stock poke) run in the
// BACKGROUND: the panel gets its answer right after the DB update + audit.
// Before 12/12 they were awaited, and a slow Apps Script push (>10 s) made
// the 15 s bridge time out → panel showed "gagal" although the DB had
// already changed. Effects for one order run strictly in order (per-order
// chain) so e.g. the sheet never receives "paid" after "done".
const chains = new Map();
export function sideEffect(orderId, label, fn) {
  const key = orderId || "_";
  const prev = chains.get(key) || Promise.resolve();
  const next = prev
    .then(() => fn())
    .catch((e) => console.warn(`[admin] ${label} failed:`, e?.message || e));
  chains.set(key, next);
  next.finally(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
  return next;
}
// Test helper: wait until every queued side effect has settled.
export async function _drainSideEffects() {
  while (chains.size) await Promise.allSettled([...chains.values()]);
}

// ── confirm_paid (Telegram: confirm_paid) ──
// _extra dari panel/bot selalu string (admin-api.js / runOrderAction). Objek
// { keep_payment_method: true } hanya dikirim pemanggil internal
// (wallet-recovery.js: saldo sudah terpotong → metode tetap 'wallet').
async function confirmPaid(id, _extra, actor) {
  const keepMethod = !!_extra && typeof _extra === "object" && _extra.keep_payment_method === true;
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (jokiConfirmBlocked(cur)) return refuseJoki();
  // Keranjang: satu pembayaran untuk semua baris → seluruh keranjang ditandai sekaligus.
  if (cur.cart_id) return confirmPaidCart(cur, keepMethod, actor);
  // Idempotent: a retried click (e.g. after a timeout) must not look like
  // a failure when the payment is already confirmed.
  if (["paid", "fulfilling", "done"].includes(cur.status)) return ok(`Sudah dibayar (status: ${cur.status})`, cur);
  // H2 (17/12): order yang DIBATALKAN PEMBELI saat belum dibayar lalu tetap dibayar lewat
  // QR yang tersimpan → boleh ditandai bayar seperti order expired. Batal oleh admin,
  // order yang pernah dibayar / di-refund tetap ditolak (lihat buyer-cancelled.js).
  const buyerCancelled = cur.status === "cancelled" && (await buyerCancelledUnpaid(cur, supabase));
  const paidAt = new Date().toISOString();
  // Sky-via-gift "sudah berteman dengan gifter": tanpa tunggu 72 jam, sama seperti
  // jalur saldo & iPaymu. Trigger DB orders_clamp_schedule_to_event menggeser
  // jadwal ke event_start untuk item pre-order → tidak masuk "Butuh proses".
  const preselect = cur.game_slug === "sky-via-gift" && cur.custom_data?.friend_preselected === true && !cur.scheduled_send_at;
  const { data: order } = await supabase
    .from("orders")
    .update({
      status: "paid",
      paid_at: paidAt,
      payment_method: keepMethod || keepsPaymentMethodOnConfirm(cur) ? cur.payment_method : "manual",
      ...(preselect ? { friend_added_at: cur.friend_added_at || paidAt, scheduled_send_at: paidAt } : {}),
    })
    .eq("id", id)
    // Status dibaca ulang di DB: baris 'cancelled' hanya lolos bila tadi terbukti batal
    // oleh pembeli (update bersyarat, jadi klik ganda / dua admin tetap satu yang menang).
    .in("status", buyerCancelled ? ["cancelled"] : ["pending_payment", "expired"])
    .select()
    .single();
  if (!order) {
    const fresh = await load(id);
    if (fresh && ["paid", "fulfilling", "done"].includes(fresh.status)) return ok(`Sudah dibayar (status: ${fresh.status})`, fresh);
    const st = fresh?.status || cur.status;
    return refuse(`Tidak bisa dikonfirmasi (status: ${st})${st === "cancelled" ? ". Hanya order yang dibatalkan pembeli saat belum dibayar yang bisa ditandai bayar." : ""}`);
  }
  // Antrean Heart/Joki yang ikut dibatalkan pembeli kembali "waiting" SEBELUM router
  // dipanggil (baris yang sama, tanpa worker → sama dengan order yang baru dibayar).
  if (buyerCancelled) {
    const rv = await reviveServiceQueue(id, supabase);
    // Order sudah "paid" tapi antreannya gagal dihidupkan → jangan diam: owner harus tahu,
    // karena router tidak akan memberi worker dan tombol tandai bayar sudah hilang (QC 17/12/2026).
    if (rv?.failed?.length) {
      sideEffect(id, "reviveAlert", () =>
        recordAlert(`⚠️ Order ${order.order_code} sudah ditandai DIBAYAR (dibatalkan pembeli lalu dibayar), tapi antrean ${rv.failed.includes("heart_orders") ? "Heart" : "Joki"} GAGAL dihidupkan lagi. Order belum masuk antrean worker — cek di panel dan kabari CCH.`, { level: "important", title: "Antrean gagal dihidupkan" }),
      );
    }
  }
  if (order.voucher_code && Number(order.voucher_discount_idr || 0) > 0) {
    const { error } = await supabase.rpc("increment_voucher_usage", { p_code: order.voucher_code });
    if (error) console.error(`[admin:confirm_paid] increment_voucher_usage failed for ${order.voucher_code}:`, error.message);
  }
  if (cur.status === "expired" || buyerCancelled) sideEffect(id, "reclaimVoucher", () => reclaimVoucherOnRevive(order));
  await audit(actor, "confirm_paid", id, snap(cur), snap(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  sideEffect(id, "heartRouter", () => kickHeartRouter(order, "confirm_paid"));
  sideEffect(id, "jokiRouter", () => kickJokiRouter(order, "confirm_paid"));
  return ok("Ditandai sudah bayar", order);
}

// ── confirm_paid untuk baris keranjang (cart) ──
// Keputusan (owner 19/12/2026): menandai SATU baris keranjang sudah bayar = seluruh
// keranjang, karena pembayarannya memang satu. Update dijalankan di baris PERTAMA
// (cart_id = id baris pertama) supaya semua jalur mengunci baris yang sama lebih dulu;
// trigger DB orders_cart_cascade menandai baris lain dalam transaksi yang sama (semua
// atau tidak sama sekali — bila ada baris yang tidak bisa dibayar, tidak ada yang berubah).
// Efek samping yang dihitung SEKALI per keranjang: pemakaian voucher & reservasi voucher.
// Per baris: audit, kartu Telegram, push Sheet (tiap baris = satu baris ORDER WEB).
const PAID_STATES = ["paid", "fulfilling", "done"];
async function confirmPaidCart(cur, keepMethod, actor) {
  const before = (await loadCartRows(supabase, cur.cart_id)) || [];
  const n = before.length;
  const anchor = before.find((r) => r.id === cur.cart_id);
  if (!anchor || n !== Number(anchor.cart_size)) return refuse("Data keranjang tidak lengkap — cek manual", 409);
  const tag = `keranjang ${anchor.cart_code}, ${n} item`;
  if (before.every((r) => PAID_STATES.includes(r.status) || r.paid_at)) return ok(`Sudah dibayar (${tag})`, cur);
  const paidAt = new Date().toISOString();
  const preselect = anchor.game_slug === "sky-via-gift" && anchor.custom_data?.friend_preselected === true && !anchor.scheduled_send_at;
  const { data: paidAnchor, error } = await supabase
    .from("orders")
    .update({
      status: "paid",
      paid_at: paidAt,
      payment_method: keepMethod || keepsPaymentMethodOnConfirm(anchor) ? anchor.payment_method : "manual",
      ...(preselect ? { friend_added_at: anchor.friend_added_at || paidAt, scheduled_send_at: paidAt } : {}),
    })
    .eq("id", anchor.id)
    // Sama dengan order tunggal: hanya dari menunggu bayar / kedaluwarsa. Keranjang yang
    // dibatalkan admin tidak bisa ditandai bayar.
    .in("status", ["pending_payment", "expired"])
    .select()
    .maybeSingle();
  const after = (await loadCartRows(supabase, cur.cart_id)) || [];
  const allPaid = after.length === n && after.every((r) => PAID_STATES.includes(r.status) || r.paid_at);
  if (!paidAnchor) {
    if (allPaid) return ok(`Sudah dibayar (${tag})`, after.find((r) => r.id === cur.id) || cur);
    if (error) console.error(`[admin:confirm_paid] keranjang ${anchor.cart_code} gagal:`, error.message);
    const st = after.find((r) => r.id === anchor.id)?.status || anchor.status;
    return refuse(`Tidak bisa dikonfirmasi (${tag}, status: ${st})${error ? ". Ada item keranjang yang tidak bisa ditandai bayar — tidak ada yang diubah." : ""}`);
  }
  if (!allPaid) {
    // Tidak boleh terjadi (trigger DB menjamin serempak). Kalau terjadi: trigger belum
    // terpasang → jangan diam.
    sideEffect(anchor.id, "cartAlert", () =>
      recordAlert(`⚠️ Keranjang ${anchor.cart_code}: baris pertama sudah DIBAYAR tapi ada item lain yang belum ikut. Cek migrasi 2026121910 (trigger orders_cart_cascade) dan tandai item lain secara manual.`, { level: "important", title: "Keranjang terbayar sebagian" }),
    );
  }
  if (hasVoucherClaim(paidAnchor)) {
    const { error: vErr } = await supabase.rpc("increment_voucher_usage", { p_code: paidAnchor.voucher_code });
    if (vErr) console.error(`[admin:confirm_paid] increment_voucher_usage failed for ${paidAnchor.voucher_code}:`, vErr.message);
  }
  if (before.some((r) => r.status === "expired")) sideEffect(anchor.id, "reclaimVoucher", () => reclaimVoucherOnRevive(paidAnchor));
  for (const row of after) {
    const was = before.find((r) => r.id === row.id);
    if (!was || was.status === row.status) continue;
    await audit(actor, "confirm_paid", row.id, snap(was), snap(row));
    sideEffect(row.id, "notifyPaid", () => notifyPaid(row));
    sideEffect(row.id, "pushOrderToSheet", () => pushOrderToSheet(row));
  }
  return ok(`Ditandai sudah bayar (${tag})`, after.find((r) => r.id === cur.id) || paidAnchor);
}

// Baris keranjang lain yang ikut berubah (trigger DB) setelah satu baris dibatalkan:
// catat audit + push Sheet per baris. Reservasi voucher dilepas pemanggil (sekali).
async function afterCartCancelled(order, actor) {
  const rows = (await loadCartRows(supabase, order.cart_id)) || [];
  for (const row of rows) {
    if (row.id === order.id || row.status !== "cancelled") continue;
    await audit(actor, "cancel_pending", row.id, { status: "pending_payment" }, snap(row));
    sideEffect(row.id, "renderCancelledCard", () => renderCancelledCard(row));
    sideEffect(row.id, "pushOrderToSheet", () => pushOrderToSheet(row));
  }
  return rows.length;
}

// ── cancel_pending (Telegram: cancel → cancel_yes) ──
async function cancelPending(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (jokiConfirmBlocked(cur)) return refuseJoki();
  const { data: order } = await supabase
    .from("orders")
    .update({ status: "cancelled" })
    // Keranjang: lewat baris PERTAMA (cart_id), urutan kunci sama dengan konfirmasi bayar;
    // baris lain ikut batal lewat trigger DB.
    .eq("id", cur.cart_id || id)
    .eq("status", "pending_payment")
    .select()
    .single();
  if (!order) {
    const fresh = await load(id);
    if (fresh?.status === "cancelled") return ok("Sudah dibatalkan", fresh);
    return refuse(`Tidak bisa dibatalkan (status: ${fresh?.status || cur.status}). Hanya order yang belum dibayar.`);
  }
  sideEffect(id, "releaseVoucher", () => releaseVoucherClaim(order));
  // Keranjang: `order` = baris PERTAMA (yang di-update), belum tentu baris yang diklik.
  // Audit ditulis untuk baris yang benar-benar di-update; baris lain (termasuk yang
  // diklik) dicatat afterCartCancelled — tepat satu baris audit per item.
  await audit(actor, "cancel_pending", order.id, snap(order.id === cur.id ? cur : { ...order, status: "pending_payment" }), snap(order));
  sideEffect(order.id, "renderCancelledCard", () => renderCancelledCard(order));
  sideEffect(order.id, "pushOrderToSheet", () => pushOrderToSheet(order));
  // Keranjang belum dibayar: tagihannya satu → membatalkan satu baris = seluruh keranjang
  // (trigger DB). Baris lain ikut dicatat & dikirim ke Sheet.
  if (order.cart_id) {
    const n = await afterCartCancelled(order, actor);
    return ok(`Keranjang dibatalkan (${n} item)`, order);
  }
  return ok("Order dibatalkan", order);
}

export function retryNeedsCheck(o) {
  if (!o || o.supplier !== "uniplay") return false;
  if (o.uniplay_inquiry_id || o.uniplay_order_id) return true;
  const log = Array.isArray(o.fulfill_log) ? o.fulfill_log : [];
  return log.some((e) => e && /confirm_failed|confirm_timeout/.test(String(e.action || "")));
}

// ── retry ──
async function retry(id, extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (isHeartOrder(cur)) return refuseHeart();
  if (isJokiOrder(cur)) return refuseJoki();
  // Bisa sudah ter-charge di UniPlay (confirm timeout / pernah inquiry) → wajib dikonfirmasi
  // admin "sudah cek dashboard" supaya tidak beli dua kali ke supplier.
  if (retryNeedsCheck(cur) && extra !== "checked") {
    return refuse("Order ini mungkin sudah ter-charge di UniPlay. Cek dashboard UniPlay dulu, lalu Retry dari panel dan pilih \"sudah dicek\".", 409);
  }
  const { data: order } = await supabase
    .from("orders")
    .update({ status: "paid" })
    .eq("id", id)
    .eq("status", "failed")
    .is("refunded_at", null)
    .select()
    .single();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (["paid", "fulfilling"].includes(fresh.status) && !fresh.refunded_at) return ok("Sudah di antrean ulang", fresh);
    return refuse(fresh.refunded_at ? "Sudah di-refund, tidak bisa retry" : `Status ${fresh.status}, retry hanya untuk order gagal`);
  }
  await audit(actor, "retry", id, snap(cur), snap(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  return ok("Dimasukkan antrean ulang", order);
}

// ── set_processing ──
async function setProcessing(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (isHeartOrder(cur)) return refuseHeart();
  if (isJokiOrder(cur)) return refuseJoki();
  if (cur.status === "fulfilling") return ok("Sudah diproses", cur);
  if (cur.status !== "paid") return refuse(`Status ${cur.status}, tidak bisa diproses`);
  const { data: order } = await supabase
    .from("orders")
    .update({ status: "fulfilling", fulfilling_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "paid")
    .select()
    .single();
  if (!order) {
    const fresh = await load(id);
    if (fresh?.status === "fulfilling") return ok("Sudah diproses", fresh);
    return refuse(`Status ${fresh?.status || "?"}, tidak bisa diproses`);
  }
  await audit(actor, "set_processing", id, snap(cur), snap(order));
  sideEffect(id, "renderProcessingCard", () => renderProcessingCard(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  return ok("Ditandai sedang diproses", order);
}

// ── mark_done ──
async function markDone(id, extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (isHeartOrder(cur)) return refuseHeart();
  if (isJokiOrder(cur)) return refuseJoki();
  // Kursi Sharing Member: gift dikirim lead (pembeli), tidak ada gifter Skyra.
  if (cur.game_slug === "sky-via-gift" && !isSharingMember(cur) && !cur.custom_data?.gifter_code) {
    return refuse("Pilih gifter dulu sebelum DONE");
  }
  // Pre-order yang harga aslinya lebih tinggi: tambahan bayar harus beres dulu (atau dilewati owner).
  if (["paid", "fulfilling"].includes(cur.status)) {
    const dueWhy = await preorderDueBlock(cur);
    if (dueWhy) return refuse(dueWhy, 409);
  }
  // Jadwal kirim (pre-order / 72 jam) belum lewat → hanya kalau dikonfirmasi eksplisit.
  if (cur.scheduled_send_at && Date.parse(cur.scheduled_send_at) > Date.now() && extra !== "force" && ["paid", "fulfilling"].includes(cur.status)) {
    return refuse(`Jadwal kirim order ini belum lewat (${cur.scheduled_send_at}). Tandai DONE dari panel dan konfirmasi kalau item memang sudah dikirim.`, 409);
  }
  const { data: order } = await supabase
    .from("orders")
    .update({ status: "done", fulfilled_at: new Date().toISOString() })
    .eq("id", id)
    .in("status", ["paid", "fulfilling"])
    .select()
    .single();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (fresh.status === "done") return ok("Sudah DONE", fresh, { wa_url: buildInvoiceWaUrl(fresh) });
    return refuse(`Tidak bisa DONE (status: ${fresh.status})`);
  }
  await audit(actor, "mark_done", id, snap(cur), snap(order));
  sideEffect(id, "notifyFulfilled", () => notifyFulfilled(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  sideEffect(id, "pokeStockRecompute", () => pokeStockRecompute(`panel:done:${order.order_code}`));
  return ok("Ditandai DONE", order, { wa_url: buildInvoiceWaUrl(order) });
}

// ── mark_failed ──
async function markFailed(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (isHeartOrder(cur)) return refuseHeart();
  if (isJokiOrder(cur)) return refuseJoki();
  // Sharing: tidak bisa digagalkan sejak 3 hari sebelum season mulai.
  if (["paid", "fulfilling"].includes(cur.status)) {
    const lockWhy = await sharingRefundBlock(cur);
    if (lockWhy) return refuse(lockWhy, 409);
  }
  const { data: order } = await supabase
    .from("orders")
    .update({ status: "failed" })
    .eq("id", id)
    .in("status", ["paid", "fulfilling"])
    .select()
    .single();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (fresh.status === "failed") return ok("Sudah FAILED", fresh);
    return refuse(`Status ${fresh.status}, FAILED hanya untuk order dibayar/diproses`);
  }
  await audit(actor, "mark_failed", id, snap(cur), snap(order));
  sideEffect(id, "notifyFailed", () => notifyFailed(order, "Manual admin override"));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  return ok("Ditandai FAILED", order);
}

// Guard lost update untuk aksi yang menulis ulang SELURUH custom_data dari snapshot `cur`:
// update hanya lolos bila kunci yang dikelola panel (gifter, tanda joki add-on) masih sama
// dengan yang dibaca. Admin lain mengubah di antaranya → 0 baris → "muat ulang".
function guardCustom(q, cur) {
  const cd = cur?.custom_data || {};
  for (const k of ["gifter_code", "addon_joki_at"]) {
    const v = cd[k];
    q = v == null ? q.is(`custom_data->>${k}`, null) : q.eq(`custom_data->>${k}`, typeof v === "string" ? v : JSON.stringify(v));
  }
  return q;
}
const STALE_MSG = "Data order baru saja diubah admin lain — muat ulang dulu.";

async function gifterByName(name) {
  const res = await fetchGifters();
  return res?.gifters?.find((g) => g.name === name) || null;
}

// ── assign_gifter (order without a gifter; does NOT mark done) ──
async function assignGifter(id, extra, actor) {
  const name = String(extra || "").trim();
  if (!name) return refuse("Gifter kosong", 400);
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (cur.game_slug !== "sky-via-gift") return refuse("Bukan order Sky Gift");
  if (cur.custom_data?.gifter_code === name) return ok(`Sudah gifter ${name}`, cur);
  if (cur.custom_data?.gifter_code) return refuse("Sudah punya gifter, pakai Ganti gifter");
  if (!["paid", "fulfilling"].includes(cur.status)) return refuse(`Status ${cur.status}, gifter hanya untuk order dibayar`);
  if (!(await gifterByName(name))) return refuse("Gifter tidak ditemukan di sheet");
  const newCustom = { ...(cur.custom_data || {}), gifter_code: name, needs_admin_pick: false };
  const { data: order } = await guardCustom(
    supabase.from("orders").update({ custom_data: newCustom }).eq("id", id).in("status", ["paid", "fulfilling"]),
    cur,
  )
    .select()
    .maybeSingle();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (fresh.custom_data?.gifter_code === name) return ok(`Sudah gifter ${name}`, fresh);
    if (fresh.custom_data?.gifter_code) return refuse(`Gifter sudah dipilih admin lain (${fresh.custom_data.gifter_code}) — muat ulang.`, 409);
    return refuse("Gagal menyimpan gifter (status berubah?)");
  }
  await audit(actor, "assign_gifter", id, snap(cur), snap(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  return ok(`Gifter ${name} dipilih`, order);
}

// ── change_gifter (Telegram: change_gifter_do) ──
async function changeGifter(id, extra, actor, opts = {}) {
  const name = String(extra || "").trim();
  if (!name) return refuse("Gifter kosong", 400);
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (cur.game_slug !== "sky-via-gift") return refuse("Bukan order Sky Gift");
  const oldGifter = cur.custom_data?.gifter_code || null;
  if (!oldGifter) return refuse("Belum ada gifter, pakai Pilih gifter");
  if (name === oldGifter) return ok(`Sudah gifter ${name}`, cur);
  // Panel mengirim gifter yang dilihat admin; sudah diganti admin lain → jangan timpa.
  if (opts.expect != null && opts.expect !== "" && opts.expect !== oldGifter) {
    return refuse(`Gifter sudah diganti admin lain (sekarang ${oldGifter}) — muat ulang.`, 409);
  }
  const picked = await gifterByName(name);
  if (!picked) return refuse("Gifter tidak ditemukan di sheet");
  const nowIso = new Date().toISOString();
  const newCustom = {
    ...(cur.custom_data || {}),
    gifter_code: name,
    gifter_rate_idr_at_pick: Number(picked.rate_idr) || null,
    gifter_sisa_usd_at_pick: Number(picked.sisa_usd) || null,
    gifter_changed_from: oldGifter,
    gifter_changed_at: nowIso,
    // "Sudah berteman" dari pembeli hanya berlaku untuk gifter pilihannya. Gifter baru =
    // pertemanan baru, jadi tombol Friend Added harus muncul lagi.
    friend_preselected: false,
  };
  const { data: order } = await guardCustom(
    supabase.from("orders").update({ custom_data: newCustom, friend_added_at: null, scheduled_send_at: null }).eq("id", id).in("status", ["paid", "fulfilling"]),
    cur,
  )
    .select()
    .maybeSingle();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (!["paid", "fulfilling"].includes(fresh.status)) return refuse(`Gagal (status: ${fresh.status})`);
    return refuse(STALE_MSG, 409);
  }
  await audit(actor, "change_gifter", id, snap(cur), snap(order));
  if (!isManualOrder(order)) sideEffect(id, "notifyAdmin", () => notifyAdmin(
      `🔁 <b>GIFTER DIGANTI</b> (panel)\n\n<code>${order.order_code}</code>\n` +
        `<b>${oldGifter}</b> → <b>${name}</b>\n` +
        `<i>72h di-reset. Tekan Friend Added lagi kalau pembeli sudah temenan.</i>`,
      {},
      { kind: "gifter_changed", level: "info", orderCode: order.order_code },
    ));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  return ok(`Gifter ${oldGifter} → ${name}. 72 jam di-reset.`, order);
}

// ── friend_added ──
async function friendAdded(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  const now = new Date();
  const scheduled = new Date(now.getTime() + 72 * 60 * 60 * 1000);
  const { data: order } = await supabase
    .from("orders")
    .update({ friend_added_at: now.toISOString(), scheduled_send_at: scheduled.toISOString() })
    .eq("id", id)
    .eq("game_slug", "sky-via-gift")
    .in("status", ["paid", "fulfilling"])
    .is("friend_added_at", null)
    .select()
    .single();
  if (!order) {
    if (cur.game_slug !== "sky-via-gift") return refuse("Bukan order Sky Gift");
    if (!["paid", "fulfilling"].includes(cur.status)) return refuse(`Status ${cur.status}, Friend Added hanya untuk order dibayar`);
    const fresh = (await load(id)) || cur;
    if (fresh.friend_added_at) return ok("Sudah ditandai Friend Added", fresh, { scheduled_send_at: fresh.scheduled_send_at });
    return refuse("Tidak bisa Friend Added (status berubah?)");
  }
  await audit(actor, "friend_added", id, snap(cur), snap(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  // scheduled_send_at as stored (DB trigger clamps it to the event start).
  return ok("Friend Added", order, { scheduled_send_at: order.scheduled_send_at });
}

// ── friend_reset (Batal berteman) ──
// Ternyata belum berteman: kosongkan Friend Added + jadwal 72 jam tanpa ganti gifter.
// Juga mematikan "sudah berteman" dari pembeli, supaya tombol Friend Added muncul lagi.
async function friendReset(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (cur.game_slug !== "sky-via-gift") return refuse("Bukan order Sky Gift");
  if (!["paid", "fulfilling"].includes(cur.status)) return refuse(`Status ${cur.status}, Batal berteman hanya untuk order dibayar`);
  const pre = cur.custom_data?.friend_preselected === true;
  if (!cur.friend_added_at && !cur.scheduled_send_at && !pre) return ok("Memang belum berteman", cur);
  const newCustom = { ...(cur.custom_data || {}), friend_preselected: false, friend_reset_at: new Date().toISOString() };
  const { data: order } = await guardCustom(
    supabase.from("orders").update({ custom_data: newCustom, friend_added_at: null, scheduled_send_at: null }).eq("id", id).in("status", ["paid", "fulfilling"]),
    cur,
  )
    .select()
    .maybeSingle();
  if (!order) {
    const fresh = (await load(id)) || cur;
    if (!["paid", "fulfilling"].includes(fresh.status)) return refuse(`Gagal (status: ${fresh.status})`);
    return refuse(STALE_MSG, 409);
  }
  await audit(actor, "friend_reset", id, snap(cur), snap(order));
  sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(order));
  sideEffect(id, "notifyPaid", () => notifyPaid(order));
  return ok("Batal berteman. Tekan Friend Added lagi kalau sudah berteman.", order);
}

// ── addon_joki (explicit on/off, not a blind toggle) ──
async function addonJoki(id, extra, actor) {
  const want = String(extra || "");
  if (!["on", "off"].includes(want)) return refuse("extra harus on/off", 400);
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (!cur.custom_data?.addon_friendship_opened) return refuse("Order ini tidak membeli add-on");
  const cd = { ...(cur.custom_data || {}) };
  if (want === "on") {
    if (cd.addon_joki_at) return ok("Sudah ditandai order joki", cur);
    cd.addon_joki_at = new Date().toISOString();
  } else {
    if (!cd.addon_joki_at) return ok("Belum ditandai", cur);
    delete cd.addon_joki_at;
  }
  const { data: order, error } = await guardCustom(supabase.from("orders").update({ custom_data: cd }).eq("id", id), cur).select().maybeSingle();
  if (error) return refuse("Gagal menyimpan");
  if (!order) {
    const fresh = (await load(id)) || cur;
    const isOn = !!fresh.custom_data?.addon_joki_at;
    if (isOn === (want === "on")) return ok(want === "on" ? "Sudah ditandai order joki" : "Belum ditandai", fresh);
    return refuse(STALE_MSG, 409);
  }
  await audit(actor, "addon_joki", id, snap(cur), snap(order));
  return ok(want === "on" ? "Ditandai sudah order joki" : "Tanda joki dibatalkan", order);
}

// Aturan metode bayar (owner 17/12/2026, src/money.js): PayPal bisa refund (harga
// dasar; fee PayPal tidak kembali; tanpa potongan), Wise & legacy tidak.
function refundGuard(order) {
  const methodWhy = refundMethodBlock(order);
  if (methodWhy) return methodWhy;
  if (!["done", "failed"].includes(order.status)) return `Status ${order.status}, refund hanya untuk DONE/gagal`;
  if (order.refunded_at) return "Sudah di-refund";
  return null;
}

// ── refund_preview (no mutation) ──
async function refundPreview(id, extra) {
  const mode = String(extra || "");
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  const why = refundGuard(cur) || (await sharingRefundBlock(cur));
  if (why) return refuse(why);
  if (mode === "wallet" && !cur.user_id) return refuse("Order tamu (tanpa akun), pakai mode manual");
  const modeWhy = refundModeBlock(cur, mode);
  if (modeWhy) return refuse(modeWhy);
  const { fee, net } = refundBreakdown(cur);
  const paypal = isPaypalRefund(cur);
  return ok("Rincian refund", cur, {
    total_idr: Number(cur.total_idr || 0),
    fee_idr: fee,
    net_idr: net,
    // PayPal: fee 0. usd_base = USD yang dikirim balik lewat PayPal (mode manual);
    // null bila tidak tercatat (mode manual sudah ditolak di atas).
    paypal,
    usd_base: paypal ? paypalRefundUsd(cur).usd : null,
    can_wallet: !!cur.user_id,
    buyer_name: cur.custom_data?.buyer_name || null,
  });
}

// ── refund_do (refund_order RPC enforces the real guards) ──
// Refund umum: order Heart wajib lewat menu Heart (yang memanggil refundDoCore).
async function refundDo(id, extra, actor) {
  const cur = await load(id);
  if (cur && isHeartOrder(cur)) return refuseHeart();
  if (cur && isJokiOrder(cur)) return refuseJoki();
  return refundDoCore(id, extra, actor);
}

export async function refundDoCore(id, extra, actor) {
  const mode = String(extra || "");
  if (!["wallet", "manual"].includes(mode)) return refuse("Mode refund tidak valid", 400);
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  // Retried click after a timeout: the refund already went through.
  if (cur.refunded_at) return ok("Sudah di-refund", cur);
  const why = refundGuard(cur) || (await sharingRefundBlock(cur));
  if (why) return refuse(why);
  // PayPal manual tanpa USD tercatat / USD tidak wajar → tolak sebelum RPC (pesan Indonesia).
  const modeWhy = refundModeBlock(cur, mode);
  if (modeWhy) return refuse(modeWhy);
  const adminLabel = actor?.label ? `panel:${actor.label}` : "panel";
  const { data: result, error } = await supabase.rpc("refund_order", {
    p_order_id: id,
    p_mode: mode,
    p_admin_label: adminLabel,
  });
  if (error) return refuse(`Refund gagal: ${String(error.message || "").slice(0, 200)}`);
  const fresh = await load(id);
  const refundUsd = result?.refund_usd ?? null;
  await audit(actor, "refund_do", id, snap(cur), { ...snap(fresh), mode, net_idr: result?.net_idr ?? null, ...(refundUsd != null ? { refund_usd: refundUsd } : {}) });
  if (fresh) {
    sideEffect(id, "notifyRefunded", () => notifyRefunded(fresh, result || {}, adminLabel));
    sideEffect(id, "pushOrderToSheet", () => pushOrderToSheet(fresh));
  }
  return ok(refundUsd != null ? `Refund tercatat — kirim balik lewat PayPal: ${fmtUsd(refundUsd)}` : "Refund berhasil", fresh || cur, { net_idr: result?.net_idr ?? null, fee_idr: result?.fee_idr ?? null, refund_usd: refundUsd, mode });
}

// ── set_product_hidden (id = product id) ──
async function setProductHidden(id, extra, actor) {
  const want = String(extra || "");
  if (!["on", "off"].includes(want)) return refuse("extra harus on/off", 400);
  const { data: cur } = await supabase.from("products").select("id, name, is_available, admin_hidden, supplier").eq("id", id).maybeSingle();
  if (!cur) return refuse("Produk tidak ditemukan", 404);
  if (cur.supplier === "heart") return refuse("Produk Heart diatur dari menu Heart", 409);
  if (cur.supplier === JOKI_SUPPLIER) return refuse(JOKI_PRODUCT_MSG, 409);
  const patch = want === "on" ? { admin_hidden: true, is_available: false } : { admin_hidden: false };
  const { data: prod, error } = await supabase.from("products").update(patch).eq("id", id).select("id, name, is_available, admin_hidden").single();
  if (error || !prod) return refuse(`Gagal menyimpan: ${error?.message || "?"}`);
  await audit(actor, "set_product_hidden", null, { product_id: id, name: cur.name, admin_hidden: cur.admin_hidden, is_available: cur.is_available }, { product_id: id, admin_hidden: prod.admin_hidden, is_available: prod.is_available });
  // Unhide: let the owning sync restore is_available (sheet pull ≤5 min,
  // Apps Script recompute for saldo-driven games).
  if (want === "off") pokeStockRecompute(`panel:unhide:${id}`).catch(() => {});
  return { status: 200, ok: true, message: want === "on" ? "Disembunyikan dari web" : "Ditampilkan lagi (stok mengikuti sync, maks 5 menit)", data: prod };
}

// ── recheck (UniPlay) ──
async function recheck(id, _extra, actor) {
  const cur = await load(id);
  if (!cur) return refuse("Order tidak ditemukan", 404);
  if (cur.supplier !== "uniplay") return refuse("Cek ulang hanya untuk order UniPlay");
  const result = await recheckUniPlayOrder(id);
  await audit(actor, "recheck", id, snap(cur), { success: !!result?.success, message: result?.message || null });
  return result?.success ? ok("Cek ulang selesai", await load(id)) : refuse(`Cek ulang gagal: ${result?.message || "?"}`);
}

export const ORDER_ACTIONS = {
  confirm_paid: confirmPaid,
  cancel_pending: cancelPending,
  retry,
  set_processing: setProcessing,
  mark_done: markDone,
  mark_failed: markFailed,
  assign_gifter: assignGifter,
  change_gifter: changeGifter,
  friend_added: friendAdded,
  friend_reset: friendReset,
  addon_joki: addonJoki,
  refund_preview: refundPreview,
  refund_do: refundDo,
  set_product_hidden: setProductHidden,
  recheck,
};

// Satu pintu aksi order dari panel (POST /admin/action dan "cocokkan mutasi" GoPay):
// legacyGuard + argumen yang sama (extra = string ≤80, opts.expect) supaya jalur lain
// tidak melewati penjagaan order manual lama.
export async function runOrderAction(action, id, extra, actor, opts = {}) {
  const fn = Object.prototype.hasOwnProperty.call(ORDER_ACTIONS, action) ? ORDER_ACTIONS[action] : null;
  if (!fn) return { status: 400, ok: false, message: "action tidak dikenal" };
  const legacy = await legacyGuard(action, id);
  if (legacy) return legacy;
  const ex = extra == null ? "" : String(extra).slice(0, 80);
  return fn(id, ex, actor, { expect: opts.expect == null ? null : String(opts.expect).slice(0, 80) });
}
