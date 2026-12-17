-- ⚠️ DIGANTIKAN 17/12/2026 oleh migrasi web supabase/migrations/2026121710_paypal_refund.sql
-- (PayPal bisa refund harga dasar; Wise / legacy tetap ditolak). JANGAN jalankan file ini
-- lagi setelah migrasi itu terpasang — isinya akan mengembalikan aturan lama.
-- Fix #1 (QC keuangan 14/12/2026): order PayPal/Wise hasil migrasi (Heart/Joki) punya
-- payment_method 'legacy_paypal' / 'legacy_wise' dan juga TIDAK boleh di-refund.
-- Sama persis dengan definisi live (dibaca 14/12/2026) kecuali guard internasional.
-- CREATE OR REPLACE mempertahankan grant/owner yang ada.
CREATE OR REPLACE FUNCTION public.refund_order(p_order_id uuid, p_mode text, p_admin_label text, p_fee_pct numeric DEFAULT 0.007)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_order orders%rowtype; v_wallet_resp jsonb; v_new_balance bigint := null; v_fee_idr bigint := 0; v_net_idr bigint;
begin
  if p_mode not in ('wallet', 'manual') then
    raise exception 'invalid refund mode: % (expected wallet or manual)', p_mode using errcode = '22023';
  end if;
  select * into v_order from orders where id = p_order_id for update;
  if not found then raise exception 'order not found: %', p_order_id using errcode = 'P0002'; end if;
  if lower(coalesce(v_order.payment_method, '')) in ('paypal', 'wise', 'legacy_paypal', 'legacy_wise') then
    raise exception 'international order (%) is non-refundable', v_order.payment_method using errcode = 'P0001';
  end if;
  if v_order.status not in ('done', 'failed') then
    raise exception 'order status is %, only done/failed can be refunded', v_order.status using errcode = 'P0001';
  end if;
  if v_order.refunded_at is not null then
    raise exception 'order already refunded at % (mode=%)', v_order.refunded_at, coalesce(v_order.refund_mode, '?') using errcode = 'P0001';
  end if;
  v_fee_idr := public.refund_fee_idr(v_order);
  v_net_idr := greatest(0, v_order.total_idr::bigint - v_fee_idr);
  if p_mode = 'wallet' then
    if v_order.user_id is null then
      raise exception 'order has no user_id (guest), cannot refund to wallet — use manual mode' using errcode = 'P0001';
    end if;
    v_wallet_resp := apply_wallet_tx(
      p_user_id => v_order.user_id, p_tx_type => 'refund_wallet', p_amount_idr => v_net_idr,
      p_description => format('Refund order %s (fee %s, net %s of %s)', v_order.order_code, v_fee_idr::text, v_net_idr::text, v_order.total_idr::text),
      p_related_order_id => v_order.id, p_midtrans_order_id => null);
    v_new_balance := (v_wallet_resp ->> 'balance')::bigint;
  end if;
  update orders set status = 'refunded', refunded_at = now(), refund_mode = p_mode, refunded_by = p_admin_label, updated_at = now() where id = p_order_id;
  return jsonb_build_object('ok', true, 'order_code', v_order.order_code, 'total_idr', v_order.total_idr,
    'fee_pct', case when v_order.total_idr > 0 then round(v_fee_idr::numeric / v_order.total_idr, 4) else 0 end,
    'fee_idr', v_fee_idr, 'net_idr', v_net_idr, 'mode', p_mode, 'user_id', v_order.user_id, 'new_balance', v_new_balance);
end; $function$;
