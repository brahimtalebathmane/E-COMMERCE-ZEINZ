-- Down for 085: removes the WhatsApp inbox. DESTRUCTIVE: every stored
-- conversation, message and webhook event is lost (take a backup first).
-- Rows 085 wrote into whatsapp_contacts / whatsapp_ad_clicks are kept: they
-- are the same data the Railway worker wrote and old code reads them.
-- Objects in the wa-media bucket are not deleted here (Supabase blocks SQL
-- deletes on storage.objects); empty the bucket from the dashboard first if
-- it must go, then the last statement removes it.
begin;

drop function if exists public.wa_claim_stale_webhook_events(integer);
drop function if exists public.wa_apply_message_status(text, text, text, timestamptz, text);
drop function if exists public.wa_ingest_message(jsonb);

do $$
begin
  if exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wa_messages') then
    alter publication supabase_realtime drop table public.wa_messages;
  end if;
  if exists (select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'wa_conversations') then
    alter publication supabase_realtime drop table public.wa_conversations;
  end if;
end $$;

drop table if exists public.wa_webhook_events;
drop table if exists public.wa_messages;
drop table if exists public.wa_conversations;

delete from storage.buckets b
where b.id = 'wa-media'
  and not exists (select 1 from storage.objects o where o.bucket_id = 'wa-media');

commit;
