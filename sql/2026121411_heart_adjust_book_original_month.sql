-- Fix #6 (QC keuangan 14/12/2026): baris koreksi Heart ('adjust') dibukukan di BULAN
-- KIRIMAN ASLI, bukan bulan koreksi.
--   • delivered_at baris adjust = delivered_at kiriman asli (payrollMonthly mengelompokkan
--     per bulan WIB dari delivered_at; urutan sama → id koreksi > id asli tetap sesudahnya).
--   • KECUALI bulan asli sudah ada pembayaran (heart_payroll_adjustments kind payment/
--     withdraw > 0 untuk worker itu): potongan DIBAWA ke bulan berjalan (delivered_at = now())
--     dan reason diberi catatan "[dibawa dari YYYY-MM — bulan asal sudah dibayar]".
--   • Saldo minus yang mungkin muncul ditangani di kode (resignSettlement / totalOwed net).
-- Berlaku untuk heart_adjust_delivery (koreksi worker/admin, void) dan cabang over-log
-- heart_set_received. Selain itu identik dengan definisi live (dibaca 14/12/2026).
-- Tidak mengubah baris lama.

create or replace function public.heart_adjust_book_at(p_worker uuid, p_original timestamptz)
 returns timestamptz
 language sql
 stable
 set search_path to 'public'
as $function$
  select case
    when exists (
      select 1 from public.heart_payroll_adjustments a
      where a.worker_id = p_worker
        and a.kind in ('payment','withdraw')
        and coalesce(a.amount_idr,0) > 0
        and a.month = date_trunc('month', p_original at time zone 'Asia/Jakarta')::date
    )
    and date_trunc('month', p_original at time zone 'Asia/Jakarta') <> date_trunc('month', now() at time zone 'Asia/Jakarta')
    then now()
    else p_original
  end
$function$;

create or replace function public.heart_adjust_reason(p_worker uuid, p_original timestamptz, p_reason text)
 returns text
 language sql
 stable
 set search_path to 'public'
as $function$
  select case when public.heart_adjust_book_at(p_worker, p_original) = p_original then p_reason
    else p_reason || ' [dibawa dari ' || to_char(p_original at time zone 'Asia/Jakarta', 'YYYY-MM') || ' — bulan asal sudah dibayar]'
  end
$function$;

revoke all on function public.heart_adjust_book_at(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.heart_adjust_reason(uuid, timestamptz, text) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.heart_adjust_delivery(p_delivery bigint, p_actual integer, p_reason text, p_by uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  d public.heart_deliveries%rowtype;
  h public.heart_orders%rowtype;
  eff int;
  diff int;
  new_sent int;
begin
  select * into d from public.heart_deliveries where id = p_delivery and status = 'sent';
  if not found then return jsonb_build_object('ok',false,'code','not_found'); end if;
  select * into h from public.heart_orders where order_id = d.order_id for update;
  select d.amount + coalesce(sum(amount),0) into eff from public.heart_deliveries where adjusts_id = d.id;
  if p_actual < 0 or p_actual >= eff then return jsonb_build_object('ok',false,'code','actual_must_be_less','current',eff); end if;
  diff := eff - p_actual;
  insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status,
    adjusts_id, reason, rate_snap, late, wage_idr, created_by)
  values (d.order_id, d.worker_id, d.product_type,
    public.heart_adjust_book_at(d.worker_id, d.delivered_at), d.sky_day, -diff, 'adjust', d.id,
    public.heart_adjust_reason(d.worker_id, d.delivered_at, coalesce(p_reason,'Partial Received')),
    d.rate_snap, d.late, round(-diff::numeric * d.rate_snap / 100, 2), p_by);
  new_sent := h.sent - diff;
  update public.heart_orders set sent = greatest(new_sent,0),
    queue_status = case when queue_status = 'done' and new_sent < qty then 'running' else queue_status end,
    completed_at = case when queue_status = 'done' and new_sent < qty then null else completed_at end
  where order_id = d.order_id;
  return jsonb_build_object('ok',true,'order_id',d.order_id,'diff',diff,'sent',new_sent,'qty',h.qty,
    'reopened', h.queue_status = 'done' and new_sent < h.qty);
end; $function$;

CREATE OR REPLACE FUNCTION public.heart_set_received(p_order uuid, p_worker uuid, p_received integer, p_rate numeric, p_late boolean, p_sky_day date, p_by uuid, p_dry_run boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  h public.heart_orders%rowtype;
  diff int;
  rem int;
  take int;
  eff int;
  new_status text;
  d record;
begin
  select * into h from public.heart_orders where order_id = p_order for update;
  if not found then return jsonb_build_object('ok',false,'code','not_found'); end if;
  if h.worker_id is distinct from p_worker then return jsonb_build_object('ok',false,'code','not_yours'); end if;
  if h.queue_status in ('cancelled','waiting','preorder') then
    return jsonb_build_object('ok',false,'code','bad_status','queue_status',h.queue_status);
  end if;
  if p_received is null or p_received < 0 then return jsonb_build_object('ok',false,'code','bad_amount'); end if;
  if p_received > h.qty then return jsonb_build_object('ok',false,'code','over_qty','qty',h.qty,'sent',h.sent); end if;
  diff := p_received - h.sent;
  new_status := case when p_received >= h.qty then 'done'
                     when h.queue_status = 'done' then 'running' else h.queue_status end;
  if diff = 0 and new_status = h.queue_status then
    return jsonb_build_object('ok',true,'code','no_change','sent',h.sent,'qty',h.qty,'diff',0,'queue_status',h.queue_status);
  end if;
  if p_dry_run then
    return jsonb_build_object('ok',true,'dry_run',true,'sent',h.sent,'received',p_received,'qty',h.qty,'diff',diff,
      'queue_status',h.queue_status,'new_status',new_status);
  end if;
  rem := 0;
  if diff > 0 then
    insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status,
      reason, rate_snap, late, wage_idr, created_by)
    values (p_order, p_worker, h.product_type, now(), p_sky_day, diff, 'sent',
      'Backfill - Admin recorded missing delivery', coalesce(p_rate,0), coalesce(p_late,false),
      round(diff::numeric * coalesce(p_rate,0) / 100, 2), p_by);
  elsif diff < 0 then
    rem := -diff;
    for d in
      select x.* from public.heart_deliveries x
      where x.order_id = p_order and x.worker_id = p_worker and x.status in ('sent','legacy') and x.amount > 0
      order by x.delivered_at desc, x.id desc
    loop
      exit when rem <= 0;
      select d.amount + coalesce(sum(a.amount),0) into eff from public.heart_deliveries a where a.adjusts_id = d.id;
      take := least(eff, rem);
      if take > 0 then
        insert into public.heart_deliveries (order_id, worker_id, product_type, delivered_at, sky_day, amount, status,
          adjusts_id, reason, rate_snap, late, wage_idr, created_by)
        values (d.order_id, d.worker_id, d.product_type,
          public.heart_adjust_book_at(d.worker_id, d.delivered_at), d.sky_day, -take, 'adjust', d.id,
          public.heart_adjust_reason(d.worker_id, d.delivered_at, 'Adjustment - Over-log (customer report)'),
          d.rate_snap, d.late, round(-take::numeric * d.rate_snap / 100, 2), p_by);
        rem := rem - take;
      end if;
    end loop;
  end if;
  update public.heart_orders set sent = p_received, queue_status = new_status,
    completed_at = case when new_status = 'done' then coalesce(completed_at, now()) else null end
  where order_id = p_order;
  return jsonb_build_object('ok',true,'sent',h.sent,'received',p_received,'qty',h.qty,'diff',diff,
    'queue_status',h.queue_status,'new_status',new_status,'unlogged',rem);
end; $function$;
