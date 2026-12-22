-- Catatan status terakhir tiap order yang SUDAH sampai ke Google Sheet (ORDER WEB /
-- ORDER BY MANUAL). Dipakai src/sheet-resync.js untuk mengulang push yang gagal.
-- Hanya service role (VPS) yang menyentuh tabel ini: RLS aktif tanpa policy.
create table if not exists public.order_sheet_sync (
  order_id uuid primary key references public.orders(id) on delete cascade,
  synced_status text,
  attempts integer not null default 0,
  alerted_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.order_sheet_sync enable row level security;

-- Isi awal: semua order berbayar dianggap sudah sinkron (dicek manual 22/12/2026),
-- supaya job tidak mengirim ulang ratusan order lama.
insert into public.order_sheet_sync (order_id, synced_status)
select id, status::text from public.orders where paid_at is not null
on conflict (order_id) do nothing;
