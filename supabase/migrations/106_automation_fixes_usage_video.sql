-- 106_automation_fixes_usage_video.sql
-- Automation track 1 fixes, phase 5 (owner brief 2026-12-03, section 12):
-- the product's usage video. Behind usage_video_enabled (off by default).
--   * products.usage_video_url (public-assets, ≤ 16 MB, checked on upload),
--     usage_video_media_id (a provider media id when one is stored; null =
--     sent by link), usage_video_bytes.
--   * orders.usage_video_sent / usage_video_sent_at: the customer received
--     the video before the order summary (or earlier in the same chat).
--   * The video goes before the summary; the summary waits for the video's
--     "sent" status (automation_message_status) or 10 s.
--   * The bot's rule sentences about video requests are replaced in memory
--     while the switch is on (switch_rule_patches); bot_rules rows unchanged.
--   * automation_report_video(day): orders with / without the video, per
--     product that has one (the report's section 7).
-- ADDITIVE ONLY: new columns (nullable or with defaults), new functions, one
-- automation_settings key. No DROP, no RENAME, no type change, no DELETE, no
-- UPDATE of orders, products or rules.
-- Down: rollbacks/106_automation_fixes_usage_video.down.sql

alter table public.automation_settings
  add column if not exists usage_video_enabled boolean not null default false;

alter table public.products
  add column if not exists usage_video_url text,
  add column if not exists usage_video_media_id text,
  add column if not exists usage_video_bytes bigint;

alter table public.products drop constraint if exists products_usage_video_bytes_check;
alter table public.products add constraint products_usage_video_bytes_check
  check (usage_video_bytes is null or (usage_video_bytes > 0 and usage_video_bytes <= 16777216));

comment on column public.products.usage_video_url is
  'Usage video sent before the order summary while automation usage_video_enabled is on (WhatsApp limit 16 MB). Null = none.';

alter table public.orders
  add column if not exists usage_video_sent boolean not null default false,
  add column if not exists usage_video_sent_at timestamptz;

-- The video of a product for a chat; already_sent = this chat already got it (not failed).
create or replace function public.automation_usage_video(p_product uuid, p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'product_id', p.id, 'name_ar', p.name_ar, 'url', p.usage_video_url, 'media_id', p.usage_video_media_id,
    'already_sent', exists (
      select 1 from public.wa_messages m
      where m.conversation_id = p_conversation and m.direction = 'out' and m.type = 'video'
        and m.raw ->> 'product_id' = p.id::text and coalesce(m.status, '') <> 'failed'))
  from public.products p
  where p.id = p_product and p.deleted_at is null and p.usage_video_url is not null
$$;

-- The order's product video (null when the product has none).
create or replace function public.automation_usage_video_order(p_order uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.automation_usage_video(o.product_id, o.wa_conversation_id) || jsonb_build_object('order_sent', o.usage_video_sent)
  from public.orders o
  where o.id = p_order and o.wa_conversation_id is not null
$$;

-- Marks the order once (compare-and-set).
create or replace function public.automation_usage_video_mark(p_order uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  update public.orders set usage_video_sent = true, usage_video_sent_at = now()
   where id = p_order and not usage_video_sent;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

-- An outbound message's delivery status, by wamid (the summary waits for "sent").
create or replace function public.automation_message_status(p_wamid text)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select m.status from public.wa_messages m where m.wamid = p_wamid order by m.created_at desc limit 1
$$;

-- Section 7 of the report: orders of the day for products that have a video, with / without it.
create or replace function public.automation_report_video(p_day date)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with b as (select p_day::timestamp at time zone 'UTC' as d0, (p_day + 1)::timestamp at time zone 'UTC' as d1),
  o as (
    select p.name_ar as product_name, o.usage_video_sent as with_video, o.status
    from public.orders o join public.products p on p.id = o.product_id, b
    where o.ordered_at >= b.d0 and o.ordered_at < b.d1 and o.deleted_at is null and p.usage_video_url is not null
  )
  select coalesce(jsonb_agg(to_jsonb(x) order by x.product_name), '[]'::jsonb) from (
    select product_name,
      count(*) filter (where with_video)::int as with_video,
      count(*) filter (where with_video and status in ('confirmed', 'shipped', 'internal_return'))::int as with_video_confirmed,
      count(*) filter (where with_video and status in ('shipped', 'internal_return'))::int as with_video_delivered,
      count(*) filter (where not with_video)::int as without_video,
      count(*) filter (where not with_video and status in ('confirmed', 'shipped', 'internal_return'))::int as without_video_confirmed,
      count(*) filter (where not with_video and status in ('shipped', 'internal_return'))::int as without_video_delivered
    from o group by product_name
  ) x
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.automation_usage_video(uuid,uuid)', 'public.automation_usage_video_order(uuid)',
    'public.automation_usage_video_mark(uuid)', 'public.automation_message_status(text)',
    'public.automation_report_video(date)']
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;

-- Section 12.4: while usage_video_enabled is on, a video request gets the usage video.
update public.automation_settings
   set switch_rule_patches = switch_rule_patches || jsonb_build_object('usage_video_enabled', jsonb_build_array(
     jsonb_build_object('find', '- طلب فيديو أو صوراً إضافية: send_product_image ثم [طلب فيديو]',
                        'replace', '- طلب فيديو: send_product_video (فيديو طريقة الاستخدام). إن لم يكن للمنتج فيديو: send_product_image ثم [طلب فيديو]. طلب صور إضافية: send_product_image.'),
     jsonb_build_object('find', 'طلب فيديو: لا يتوفر فيديو حالياً، أرسل الصورة وذكّره بضمان الاسترجاع.',
                        'replace', 'طلب فيديو: أرسل فيديو طريقة الاستخدام بـ send_product_video مع سطر قصير؛ إن لم يكن للمنتج فيديو، أرسل الصورة وذكّره بضمان الاسترجاع.')))
 where id and not (switch_rule_patches ? 'usage_video_enabled');
