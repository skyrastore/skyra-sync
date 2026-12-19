// ═══════════════════════════════════════════════════════════
// Aksi admin panel non-order (pengganti perintah Telegram):
//   ops_wallet_adjust   /saldo_add, /saldo_sub   (PIN dicek di web)
//   ops_voucher_create  /voucher_new             (aturan sama dengan bot)
//   ops_voucher_off     /voucher_off
//   ops_vip_on/off      /vip_on, /vip_off
//   ops_game_toggle     /game_on, /game_off      (games.is_active)
//   ops_stock_toggle    /stock_on, /stock_off    (products.is_available)
//   ops_pull_sheet      /pullsheet
//   ops_balance_update  balasan saldo real 22:00 (/saldocek)
//   ops_supplier_saldo  /saldo        (baca)
//   ops_gifters         /gifters_debug (baca; tanpa kolom rate/modal)
//   ops_owner_report    menu Keuangan (KHUSUS OWNER, baca; modal/laba/saldo dari LPH)
//   ops_expense_add     tambah baris PENGELUARAN di LPH (KHUSUS OWNER)
//   ops_gopay_list      Mutasi GoPay: semua notif uang masuk (baca)
//   ops_gopay_resolve   Mutasi GoPay: cocokkan ke order (konfirmasi bayar) / tandai beres
// Dipanggil dari admin-api.js setelah HMAC bridge lolos. Setiap aksi tulis
// dicatat di admin_audit_log (order_id null).
// ═══════════════════════════════════════════════════════════

import { supabase as defaultDb } from "./supabase.js";
import { pullPricelist, fetchGifters } from "./sheet-sync.js";
import { getSaldo } from "./uniplay.js";
import { postBalanceUpdate } from "./nightly-balance.js";
import { fetchOwnerReport, isOwner, addExpense } from "./owner-report.js";
import { withRequestClaim, parseRequestId, outcomeUnknown } from "./request-claim.js";
import { buyerCancelledUnpaid } from "./buyer-cancelled.js";
import { cartColumnsReady } from "./cart.js";

// Produk/game Heart diatur dari menu Heart (pricelist & cutover), bukan dari toggle umum.
export const HEART_GAME_SLUG = "heart-sky-service";
export const HEART_REFUSE_MSG = "Produk Heart diatur dari menu Heart";
// Joki Sky: produk (supplier joki-sky) & game dibuka saat cutover lewat menu/runbook Joki.
export const JOKI_GAME_SLUG = "joki-sky";
export const JOKI_REFUSE_MSG = "Produk Joki Sky diatur dari menu Joki";

const fmtIDR = (n) => "Rp" + Math.round(Number(n || 0)).toLocaleString("id-ID");
const ok = (message, data) => ({ status: 200, ok: true, message, data });
const refuse = (message, status = 400) => ({ status, ok: false, message });

export const OPS_ACTIONS = [
  "ops_wallet_adjust",
  "ops_voucher_create",
  "ops_voucher_off",
  "ops_vip_on",
  "ops_vip_off",
  "ops_game_toggle",
  "ops_stock_toggle",
  "ops_pull_sheet",
  "ops_balance_update",
  "ops_supplier_saldo",
  "ops_gifters",
  "ops_owner_report",
  "ops_expense_add",
  "ops_gopay_list",
  "ops_gopay_resolve",
];

async function audit(db, actor, action, before, after) {
  try {
    const { error } = await db.from("admin_audit_log").insert({
      admin_user_id: actor?.user_id || null,
      admin_label: actor?.label || "panel",
      source: "panel",
      action,
      order_id: null,
      before: before ?? null,
      after: after ?? null,
    });
    if (error) console.warn(`[ops] audit gagal (${action}):`, error.message);
  } catch (e) {
    console.warn(`[ops] audit gagal (${action}):`, e?.message || e);
  }
}

// auth.admin.listUsers dipaginasi (bot lama hanya membaca halaman pertama).
export async function findUserByEmail(db, email) {
  const want = String(email || "").trim().toLowerCase();
  if (!want) return null;
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw new Error(error.message);
    const users = data?.users || [];
    const u = users.find((x) => String(x.email || "").toLowerCase() === want);
    if (u) return u;
    if (users.length < 200) return null;
  }
  return null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Angka bulat dari input panel; teks/desimal/kosong → NaN (bukan diam-diam 0).
const intOf = (v) => {
  const t = String(v ?? "").trim();
  return /^-?\d+$/.test(t) ? Number(t) : NaN;
};
export const VOUCHER_PCT_MAX_ADMIN = 50;
const str = (v, max = 120) => String(v ?? "").trim().slice(0, max);

// Kolom gifter yang boleh tampil di panel (tanpa rate/modal/biaya).
export function safeGifterRow(g) {
  const out = {};
  for (const [k, v] of Object.entries(g || {})) {
    if (/rate|modal|cost|laba|profit|idr|harga|akun|account|email|xbox/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

export async function handleOps(action, params, actor, deps = {}) {
  const db = deps.supabase || defaultDb;
  const p = params && typeof params === "object" ? params : {};

  switch (action) {
    case "ops_wallet_adjust": {
      const email = str(p.email).toLowerCase();
      const mode = p.mode === "sub" ? "sub" : p.mode === "add" ? "add" : "";
      const amount = Math.abs(Math.round(Number(p.amount)));
      const note = str(p.note, 200);
      if (!EMAIL_RE.test(email)) return refuse("Email tidak valid");
      if (!mode) return refuse("Pilih tambah atau kurangi");
      if (!Number.isFinite(amount) || amount <= 0 || amount > 50_000_000) return refuse("Nominal tidak valid");
      if (note.length < 3) return refuse("Alasan wajib diisi");
      // request_id (UUID per dialog, dipakai ulang saat mengulang): permintaan yang sama tidak
      // pernah mengubah saldo dua kali. Panel lama tanpa request_id tetap jalan seperti dulu.
      if (parseRequestId(p.request_id) === false) return refuse("request_id tidak valid");
      const u = await findUserByEmail(db, email);
      if (!u) return refuse("Pengguna tidak ditemukan", 404);
      return withRequestClaim(db, p.request_id, "ops_wallet_adjust", async () => {
        const { data: w0 } = await db.from("wallets").select("balance_idr").eq("user_id", u.id).maybeSingle();
        const { data, error } = await db.rpc("apply_wallet_tx", {
          p_user_id: u.id,
          p_tx_type: mode === "add" ? "admin_add" : "admin_sub",
          p_amount_idr: mode === "add" ? amount : -amount,
          p_description: note,
          p_related_order_id: null,
          p_midtrans_order_id: null,
        });
        if (error) return { ...refuse(`Gagal: ${error.message}`, 409), uncertain: outcomeUnknown(error) };
        const balance = data?.balance ?? null;
        await audit(db, actor, "wallet_adjust", { email, balance: w0?.balance_idr ?? null }, { email, user_id: u.id, mode, amount, note, balance, request_id: parseRequestId(p.request_id) || null });
        return ok(`${mode === "add" ? "+" : "−"}${fmtIDR(amount)} untuk ${email}. Saldo baru ${fmtIDR(balance)}`, { balance });
      }, { email, mode, amount, note });
    }

    case "ops_voucher_create": {
      // /voucher_new CODE min_idr percent days (+ jenis potongan tetap & batas pemakaian).
      const code = str(p.code, 40).toUpperCase();
      const type = p.type === "fixed" ? "fixed" : "percentage";
      const min = intOf(p.min ?? "0");
      const days = p.days == null || p.days === "" ? 30 : intOf(p.days);
      if (!/^[A-Z0-9_-]{3,40}$/.test(code)) return refuse("Kode voucher 3–40 huruf/angka");
      if (!Number.isInteger(min) || min <= 0) return refuse("Minimal belanja wajib diisi");
      if (!Number.isInteger(days) || days < 1 || days > 3650) return refuse("Masa berlaku 1–3650 hari");
      let maxUses = null;
      if (p.max_uses != null && p.max_uses !== "" && p.max_uses !== 0 && p.max_uses !== "0") {
        maxUses = intOf(p.max_uses);
        if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100000) return refuse("Batas pemakaian 1–100.000 (kosongkan = tanpa batas)");
      }
      let value;
      if (type === "percentage") {
        value = intOf(p.pct ?? "0");
        if (!Number.isInteger(value) || value < 1 || value > 100) return refuse("Persen diskon 1–100");
        // Diskon besar = risiko rugi: di atas batas hanya owner (dicek ulang di VPS).
        if (value > VOUCHER_PCT_MAX_ADMIN && !(await (deps.isOwner || isOwner)(actor, { db }))) {
          return refuse(`Diskon di atas ${VOUCHER_PCT_MAX_ADMIN}% hanya bisa dibuat owner.`, 403);
        }
      } else {
        value = intOf(p.amount ?? "0");
        if (!Number.isInteger(value) || value < 1 || value > 50_000_000) return refuse("Potongan (Rp) tidak valid");
        if (value > min) return refuse(`Potongan tetap ${fmtIDR(value)} tidak boleh melebihi minimal belanja ${fmtIDR(min)}`);
      }
      const expires = new Date(Date.now() + days * 86400000).toISOString();
      const label = type === "percentage" ? `${value}%` : fmtIDR(value);
      const row = {
        code,
        title: `${label} Off · Min ${fmtIDR(min)}`,
        description: `${label} off orders of ${fmtIDR(min)} or more. Valid for ${days} day${days === 1 ? "" : "s"}.`,
        discount_type: type,
        discount_value: value,
        min_purchase_idr: min,
        max_discount_idr: null,
        max_uses: maxUses,
        per_user_limit: 1,
        is_public: true,
        is_active: true,
        expires_at: expires,
      };
      const { error } = await db.from("vouchers").insert(row);
      if (error) return refuse(/duplicate|unique/i.test(error.message) ? "Kode voucher sudah ada" : `Gagal: ${error.message}`, 409);
      await audit(db, actor, "voucher_create", null, row);
      return ok(`Voucher ${code} dibuat · ${label} · min ${fmtIDR(min)} · ${days} hari${maxUses ? ` · maks ${maxUses}x` : ""}`);
    }

    case "ops_voucher_off": {
      const code = str(p.code, 40).toUpperCase();
      if (!code) return refuse("Kode voucher wajib");
      const { data, error } = await db.from("vouchers").update({ is_active: false }).eq("code", code).select("code");
      if (error) return refuse(`Gagal: ${error.message}`, 409);
      if (!data?.length) return refuse("Voucher tidak ditemukan", 404);
      await audit(db, actor, "voucher_off", { code, is_active: true }, { code, is_active: false });
      return ok(`Voucher ${code} dinonaktifkan`);
    }

    case "ops_vip_on":
    case "ops_vip_off": {
      const email = str(p.email).toLowerCase();
      if (!EMAIL_RE.test(email)) return refuse("Email tidak valid");
      const u = await findUserByEmail(db, email);
      if (!u) return refuse("Pengguna tidak ditemukan", 404);
      if (action === "ops_vip_on") {
        const { error } = await db
          .from("vip_members")
          .upsert({ user_id: u.id, added_by: `panel:${actor?.label || "admin"}` }, { onConflict: "user_id" });
        if (error) return refuse(`Gagal menambah VIP: ${error.message}`, 409);
        await audit(db, actor, "vip_on", null, { email, user_id: u.id });
        return ok(`VIP aktif untuk ${email}`);
      }
      const { data: deleted, error } = await db.from("vip_members").delete().eq("user_id", u.id).select("user_id").maybeSingle();
      if (error) return refuse(`Gagal menghapus VIP: ${error.message}`, 409);
      if (!deleted) return ok(`${email} memang bukan VIP`);
      await audit(db, actor, "vip_off", { email, user_id: u.id }, null);
      return ok(`VIP dicabut dari ${email}`);
    }

    case "ops_game_toggle": {
      const slug = str(p.slug, 80);
      const on = p.on === true || p.on === "true";
      if (!slug) return refuse("Game wajib");
      if (slug === HEART_GAME_SLUG) return refuse(HEART_REFUSE_MSG, 409);
      if (slug === JOKI_GAME_SLUG) return refuse(JOKI_REFUSE_MSG, 409);
      const { data, error } = await db.from("games").update({ is_active: on }).eq("slug", slug).select("name");
      if (error || !data?.length) return refuse("Game tidak ditemukan", 404);
      await audit(db, actor, "game_toggle", { slug, is_active: !on }, { slug, is_active: on });
      return ok(`Game ${data[0].name} ${on ? "tampil di web" : "disembunyikan"}`);
    }

    case "ops_stock_toggle": {
      const id = str(p.product_id, 40);
      const on = p.on === true || p.on === "true";
      if (!/^[0-9a-f-]{36}$/i.test(id)) return refuse("Produk tidak valid");
      const { data: cur, error: curErr } = await db.from("products").select("supplier").eq("id", id).maybeSingle();
      if (curErr || !cur) return refuse("Produk tidak ditemukan", 404);
      if (cur.supplier === "heart") return refuse(HEART_REFUSE_MSG, 409);
      if (cur.supplier === "joki-sky") return refuse(JOKI_REFUSE_MSG, 409);
      const { data, error } = await db.from("products").update({ is_available: on }).eq("id", id).neq("supplier", "heart").neq("supplier", "joki-sky").select("name, supplier_sku");
      if (error || !data?.length) return refuse("Produk tidak ditemukan", 404);
      await audit(db, actor, "stock_toggle", { product_id: id, is_available: !on }, { product_id: id, sku: data[0].supplier_sku, is_available: on });
      return ok(`${data[0].name} ${on ? "ada stok" : "stok habis"}`);
    }

    case "ops_pull_sheet": {
      const r = await (deps.pullPricelist || pullPricelist)();
      if (!r?.success) return refuse(`Tarik Sheet gagal: ${r?.message || "unknown"}`, 502);
      await audit(db, actor, "pull_sheet", null, { upserted: r.upserted ?? null, skipped: r.skipped ?? null, deactivated: r.deactivated ?? null });
      return ok(`Sheet ditarik · diperbarui ${r.upserted ?? 0} · dilewati ${r.skipped ?? 0} · dinonaktifkan ${r.deactivated ?? 0}`, r);
    }

    case "ops_balance_update": {
      // Input tidak valid TIDAK boleh dibuang diam-diam lalu dijawab "tercatat":
      // sebutkan field mana yang salah dan tolak seluruh kiriman.
      const errors = [];
      const parseSaldo = (v, label) => {
        if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) return null;
        const n = typeof v === "number" ? v : Number(String(v).trim().replace(",", "."));
        if (!Number.isFinite(n)) { errors.push(`${label}: bukan angka`); return undefined; }
        if (n < 0) { errors.push(`${label}: tidak boleh negatif`); return undefined; }
        if (n > 100000) { errors.push(`${label}: terlalu besar`); return undefined; }
        return n;
      };
      if (p.gifters != null && !Array.isArray(p.gifters)) errors.push("Daftar gifter tidak valid");
      const gifters = [];
      for (const g of Array.isArray(p.gifters) ? p.gifters : []) {
        const name = str(g?.name, 40);
        if (!name) { errors.push("Ada gifter tanpa nama"); continue; }
        const v = parseSaldo(g?.saldo_usd, `Saldo ${name}`);
        if (typeof v === "number") gifters.push({ name, saldo_usd: v });
      }
      const login = parseSaldo(p.login_usd, "Saldo iTunes (login)");
      const roblox = parseSaldo(p.roblox_usd, "Saldo Xbox (Roblox)");
      if (errors.length) return refuse(`Belum disimpan — ${errors.slice(0, 5).join("; ")}`);
      const payload = { gifters, login_usd: login ?? null, roblox_usd: roblox ?? null };
      if (!gifters.length && payload.login_usd === null && payload.roblox_usd === null) return refuse("Isi minimal satu saldo");
      const r = await (deps.postBalanceUpdate || postBalanceUpdate)(payload);
      if (!r.success) return refuse(`Gagal kirim ke Sheet: ${r.error || "unknown"}`, 502);
      await audit(db, actor, "balance_update", null, payload);
      const d = r.data || {};
      return ok("Saldo real tercatat", {
        gifters: (Array.isArray(d.gifters) ? d.gifters : gifters).map((g) => ({ name: g.name, selisih_usd: g.selisih_usd ?? g.selisih ?? null, saldo_usd: g.saldo_usd ?? null })),
        login_selisih_usd: d.login_selisih_usd ?? null,
        roblox_selisih_usd: d.roblox_selisih_usd ?? null,
        warnings: Array.isArray(d.warnings) ? d.warnings : [],
      });
    }

    case "ops_supplier_saldo": {
      try {
        const saldo = await (deps.getSaldo || getSaldo)();
        return ok("ok", { uniplay_idr: Number(saldo) });
      } catch (e) {
        return refuse(`Gagal cek saldo UniPlay: ${e?.message || e}`, 502);
      }
    }

    case "ops_gifters": {
      const r = await (deps.fetchGifters || fetchGifters)();
      if (!r) return refuse("Gagal ambil data gifter dari Sheet", 502);
      return ok("ok", { fetched_at: r.fetched_at || null, gifters: (r.gifters || []).map(safeGifterRow) });
    }

    case "ops_owner_report": {
      // Modal/laba hanya untuk owner: dicek ulang di sini walau web sudah menyaring.
      const owner = await (deps.isOwner || isOwner)(actor, { db });
      if (!owner) return refuse("Menu Keuangan khusus owner.", 403);
      const r = await (deps.fetchOwnerReport || fetchOwnerReport)({ fresh: p.fresh === true });
      if (!r.ok) return refuse(r.message, 502);
      return ok("ok", { ...r.data, cached: !!r.cached });
    }

    case "ops_expense_add": {
      const owner = await (deps.isOwner || isOwner)(actor, { db });
      if (!owner) return refuse("Input pengeluaran khusus owner.", 403);
      const r = await (deps.addExpense || addExpense)(p);
      if (!r.ok) return refuse(r.message, r.status || 400);
      await audit(db, actor, "expense_add", null, r.data);
      return ok(r.data.duplicate ? "Sudah tercatat sebelumnya" : `Pengeluaran Rp${r.data.amount.toLocaleString("id-ID")} tercatat`, r.data);
    }

    case "ops_gopay_list": {
      const open = p.open === true;
      let q = db
        .from("gopay_mutations")
        .select("id, received_at, amount_idr, result, order_code, candidates, notif_title, notif_text, resolved_at, resolved_label, resolved_order_code, resolved_note")
        .order("received_at", { ascending: false })
        .limit(Math.min(Math.max(Number(p.limit) || 100, 1), 300));
      if (open) q = q.is("resolved_at", null).not("result", "in", "(matched,already)");
      const { data, error } = await q;
      if (error) return refuse(`Gagal baca mutasi: ${error.message}`, 502);
      const { count } = await db
        .from("gopay_mutations")
        .select("id", { count: "exact", head: true })
        .is("resolved_at", null)
        .not("result", "in", "(matched,already)");
      return ok("ok", { rows: data || [], open_count: count ?? 0 });
    }

    case "ops_gopay_resolve": {
      const id = Number(p.id);
      if (!Number.isInteger(id) || id <= 0) return refuse("Mutasi tidak valid");
      const { data: m } = await db.from("gopay_mutations").select("id, amount_idr, result, resolved_at").eq("id", id).maybeSingle();
      if (!m) return refuse("Mutasi tidak ditemukan", 404);
      if (m.resolved_at) return refuse("Mutasi ini sudah ditangani (mungkin oleh admin lain). Muat ulang daftar.", 409);
      if (["matched", "already"].includes(m.result)) return refuse("Mutasi ini sudah otomatis cocok dengan order, tidak perlu dicocokkan lagi.", 409);
      const code = str(p.order_code, 40).toUpperCase();
      const note = str(p.note, 200) || null;
      const force = p.force === true;
      let order = null;
      if (code) {
        // Keranjang (cart): yang ditagih = cart_total_idr (satu pembayaran untuk semua baris),
        // bukan total_idr baris yang kodenya diketik admin.
        let cartCols;
        try {
          cartCols = (await cartColumnsReady(db)) ? ", cart_id, cart_size, cart_total_idr" : "";
        } catch {
          return refuse("Database sedang tidak terbaca — coba lagi sebentar.", 503);
        }
        const { data: o } = await db.from("orders").select(`id, order_code, status, total_idr, payment_method, paid_at, refunded_at${cartCols}`).eq("order_code", code).maybeSingle();
        if (!o) return refuse(`Order ${code} tidak ditemukan`, 404);
        // 'cancelled' hanya diterima bila order itu dibatalkan PEMBELI saat belum dibayar
        // (H2 17/12, buyer-cancelled.js); confirm_paid memeriksa hal yang sama lagi.
        if (o.status === "cancelled" && !(await buyerCancelledUnpaid(o, db))) return refuse(`Order ${code} berstatus ${o.status}, tidak bisa dicocokkan`);
        if (!["pending_payment", "expired", "cancelled", "paid", "fulfilling", "done"].includes(o.status)) return refuse(`Order ${code} berstatus ${o.status}, tidak bisa dicocokkan`);
        // Toleransi < Rp1.000 SENGAJA (jangan diketatkan jadi "harus sama persis"): total order
        // qris_gopay = harga + kode unik (0–999). Nominal yang sama persis sudah dikonfirmasi
        // otomatis oleh /gopay/notify, jadi yang sampai ke sini justru kasus "near": pembeli
        // membayar tanpa kode unik (base ≤ nominal < base + 1000, lihat nearMissOrders).
        // Selisih ≥ Rp1.000 = kemungkinan salah order → wajib centang "paksa".
        if (["pending_payment", "expired", "cancelled"].includes(o.status) && !force) {
          const billed = Number((o.cart_id ? o.cart_total_idr : o.total_idr) || 0);
          const diff = Math.abs(Number(m.amount_idr || 0) - billed);
          if (diff >= 1000) {
            return refuse(`Nominal mutasi Rp${Number(m.amount_idr || 0).toLocaleString("id-ID")} beda dengan total ${o.cart_id ? `keranjang (${Number(o.cart_size) || "?"} item)` : "order"} Rp${billed.toLocaleString("id-ID")}. Centang "paksa" kalau memang benar.`, 409);
          }
        }
        order = o;
      }
      // Klaim mutasi DULU (atomik): dua admin bersamaan → hanya satu yang lanjut.
      const { data: claimed, error } = await db
        .from("gopay_mutations")
        .update({ resolved_at: new Date().toISOString(), resolved_by: actor?.user_id || null, resolved_label: actor?.label || "panel", resolved_order_code: order?.order_code || null, resolved_note: note })
        .eq("id", id)
        .is("resolved_at", null)
        .select("id");
      if (error) return refuse(`Gagal menandai: ${error.message}`, 502);
      if (!claimed || claimed.length === 0) return refuse("Mutasi ini baru saja ditangani admin lain. Muat ulang daftar.", 409);
      if (order && ["pending_payment", "expired", "cancelled"].includes(order.status)) {
        // Lewat pintu yang sama dengan tombol "Konfirmasi bayar" (legacyGuard + extra string).
        const run = deps.runOrderAction || (await import("./order-actions.js")).runOrderAction;
        const r = await run("confirm_paid", order.id, "", { ...actor, source: "gopay_mutation" });
        if (!r?.ok) {
          await db.from("gopay_mutations").update({ resolved_at: null, resolved_by: null, resolved_label: null, resolved_order_code: null, resolved_note: null }).eq("id", id);
          return refuse(`Gagal konfirmasi ${order.order_code}: ${r?.message || "error"}`, r?.status || 400);
        }
      }
      const resolvedCode = order?.order_code || null;
      await audit(db, actor, "gopay_resolve", { mutation_id: id, amount_idr: m.amount_idr, result: m.result }, { order_code: resolvedCode, note, force });
      return ok(resolvedCode ? `Mutasi dicocokkan ke ${resolvedCode}` : "Mutasi ditandai beres");
    }

    default:
      return refuse("aksi tidak dikenal");
  }
}
