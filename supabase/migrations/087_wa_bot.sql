-- 087_wa_bot.sql
-- The WhatsApp sales bot (phases 2–4 of the owner's brief): settings, rules
-- with history, the run ledger (tokens, cost), bot fields on products, order
-- fields for bot orders and the phone-confirmation queue, the per-
-- conversation lock, and LeadSubmitted per conversation.
--
-- Additive for old code. Orders created by the bot stay source = 'manual' +
-- manual_sale_channel = 'whatsapp' (so Purchase / LeadSubmitted / analytics
-- treat them exactly like staff-recorded WhatsApp sales) and carry
-- wa_conversation_id. "لم يرد" is a marker (call_outcome, call_attempts), the
-- status stays 'pending'.

-- 1. Settings: one row.
create table if not exists public.bot_settings (
  id boolean primary key default true check (id),
  -- Global kill switch.
  enabled boolean not null default false,
  -- When on, the bot answers only the numbers in whitelist_numbers (E.164 digits, no "+").
  whitelist_mode boolean not null default true,
  whitelist_numbers text[] not null default '{}',
  model text not null default 'claude-haiku-5-5' check (model in ('claude-haiku-5-5', 'claude-sonnet-5-5')),
  effort text not null default 'low' check (effort in ('low', 'medium', 'high')),
  human_takeover_hours integer not null default 12 check (human_takeover_hours between 0 and 168),
  debounce_seconds integer not null default 8 check (debounce_seconds between 0 and 60),
  max_history_messages integer not null default 20 check (max_history_messages between 4 and 60),
  handoff_message_ar text not null default 'شكراً لك، سيتواصل معك أحد أعضاء فريقنا في أقرب وقت.',
  handoff_message_fr text not null default 'Merci, un membre de notre équipe va vous répondre très bientôt.',
  fallback_message_ar text not null default 'عذراً، حدث خلل بسيط. سيتواصل معك أحد أعضاء فريقنا قريباً.',
  fallback_message_fr text not null default 'Désolé, un petit problème est survenu. Un membre de notre équipe va vous répondre bientôt.',
  voice_note_message_ar text not null default 'عذراً، لا يمكننا الاستماع إلى الرسائل الصوتية حالياً. هل يمكنك كتابة رسالتك من فضلك؟',
  voice_note_message_fr text not null default 'Désolé, nous ne pouvons pas écouter les messages vocaux pour le moment. Pouvez-vous écrire votre message ?',
  updated_at timestamptz not null default now(),
  updated_by uuid
);

comment on table public.bot_settings is
  'WhatsApp bot settings (single row). enabled = kill switch; whitelist_mode restricts replies to whitelist_numbers (E.164 digits without +). Read by the wa-bot Edge Function on every run.';

-- Go-live state: on, whitelist only (empty list = answers nobody until a number is added).
insert into public.bot_settings (id, enabled, whitelist_mode) values (true, true, true)
on conflict (id) do nothing;

-- 2. Rules written by the team, with history.
create table if not exists public.bot_rules (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(btrim(title)) between 1 and 200),
  content text not null check (char_length(content) <= 8000),
  category text,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  -- Soft delete: history and restore keep working.
  deleted_at timestamptz,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists bot_rules_active_order_idx on public.bot_rules (sort_order, created_at) where deleted_at is null;

create table if not exists public.bot_rules_history (
  id uuid primary key default gen_random_uuid(),
  rule_id uuid not null references public.bot_rules (id) on delete cascade,
  action text not null check (action in ('create', 'update', 'delete', 'restore')),
  title text not null,
  content text not null,
  category text,
  is_active boolean not null,
  sort_order integer not null,
  changed_by uuid,
  changed_at timestamptz not null default now()
);

create index if not exists bot_rules_history_rule_idx on public.bot_rules_history (rule_id, changed_at desc);

-- Every create / edit / delete / restore is snapshotted (a pure reorder is not).
create or replace function public.bot_rules_log_history()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_action text;
begin
  if tg_op = 'INSERT' then
    v_action := 'create';
  elsif old.deleted_at is null and new.deleted_at is not null then
    v_action := 'delete';
  elsif old.deleted_at is not null and new.deleted_at is null then
    v_action := 'restore';
  elsif (old.title, old.content, old.category, old.is_active) is not distinct from (new.title, new.content, new.category, new.is_active) then
    return new;
  else
    v_action := 'update';
  end if;
  insert into public.bot_rules_history (rule_id, action, title, content, category, is_active, sort_order, changed_by)
  values (new.id, v_action, new.title, new.content, new.category, new.is_active, new.sort_order,
          coalesce(new.updated_by, new.created_by));
  return new;
end;
$$;

drop trigger if exists trg_bot_rules_history on public.bot_rules;
create trigger trg_bot_rules_history
  after insert or update on public.bot_rules
  for each row execute function public.bot_rules_log_history();

-- Starter rules (the owner edits them from /admin/whatsapp/bot/rules).
insert into public.bot_rules (title, content, category, sort_order)
select v.title, v.content, v.category, v.sort_order
from (values
  ('الترحيب', 'رحّب بالعميل باختصار في أول رد فقط (جملة واحدة)، ثم ادخل مباشرة في الإجابة عن سؤاله. لا تكرر الترحيب في كل رسالة.', 'أسلوب', 10),
  ('المعلومات من بيانات المنتجات فقط', 'أجب فقط من بيانات المنتجات المذكورة في الكتالوج. لا تخترع أبداً سعراً أو خصماً أو مواصفات أو كمية متوفرة أو موعد توصيل. إذا لم تكن المعلومة موجودة، قل إن أحد أعضاء الفريق سيجيب، وحوّل المحادثة إلى موظف.', 'منتجات', 20),
  ('التوصيل مجاني', 'التوصيل مجاني لجميع العملاء. لا تذكر أي رسوم توصيل أبداً. اذكر أن التوصيل مجاني عندما يُسأل عنه وفي ملخص الطلب.', 'طلبات', 30),
  ('الدفع عند الاستلام', 'الدفع نقداً عند الاستلام. لا يُطلب أي دفع مسبق ولا تحويل.', 'طلبات', 40),
  ('جمع بيانات الطلب', 'لتسجيل الطلب اجمع: اسم العميل، المنطقة أو المدينة، وصفاً مختصراً للعنوان، ورقم هاتف لمكالمة التأكيد. إذا قال العميل «هذا الرقم» فاستعمل رقم واتساب الخاص به. بعد ذلك أرسل ملخصاً واضحاً (المنتج، الكمية، السعر، المجموع، التوصيل مجاني، الاسم، المنطقة، العنوان، الهاتف) وانتظر موافقة صريحة قبل تسجيل الطلب. أخبر العميل أن فريقنا سيتصل به لتأكيد الطلب.', 'طلبات', 50),
  ('التحويل إلى موظف', 'حوّل المحادثة إلى موظف فوراً في حالات: الشكاوى، الإرجاع أو الاستبدال، العميل الغاضب، طلبات الجملة، أو أي سؤال غير واضح أو لا توجد إجابته في القواعد والكتالوج.', 'تحويل', 60),
  ('اللغة والأسلوب', 'اكتب بعربية بسيطة وواضحة (افهم الحسانية لكن رد بعربية مبسطة)، أو بالفرنسية إذا كتب العميل بالفرنسية. رسائل قصيرة: سطر إلى ثلاثة أسطر، بدون عناوين أو تنسيق.', 'أسلوب', 70)
) as v(title, content, category, sort_order)
where not exists (select 1 from public.bot_rules);

-- 3. Run ledger: one row per bot run (live or test), tokens and estimated cost.
create table if not exists public.bot_runs (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid references public.wa_conversations (id) on delete set null,
  dry_run boolean not null default false,
  trigger_message_id uuid,
  model text not null,
  effort text,
  outcome text not null check (outcome in ('replied', 'discarded', 'skipped', 'handoff', 'voice_note', 'fallback', 'failed', 'dry_run')),
  skip_reason text,
  model_calls integer not null default 0,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd numeric(12, 6) not null default 0,
  latency_ms integer,
  tool_calls jsonb not null default '[]'::jsonb,
  stop_reason text,
  error text,
  created_at timestamptz not null default now()
);

create index if not exists bot_runs_created_at_idx on public.bot_runs (created_at desc);
create index if not exists bot_runs_conversation_idx on public.bot_runs (conversation_id, created_at desc);

alter table public.wa_messages drop constraint if exists wa_messages_bot_run_id_fkey;
alter table public.wa_messages add constraint wa_messages_bot_run_id_fkey
  foreign key (bot_run_id) references public.bot_runs (id) on delete set null;

-- 4. Conversation: the last customer message the bot has handled.
alter table public.wa_conversations
  add column if not exists bot_last_input_at timestamptz;

-- 5. Products: bot fields only (name, price, description stay the product's own).
alter table public.products
  add column if not exists bot_enabled boolean not null default false,
  add column if not exists bot_notes text,
  add column if not exists bot_image_url text,
  add column if not exists bot_sort_order integer not null default 0;

comment on column public.products.bot_enabled is 'The WhatsApp bot may offer this product (local-operations, owned products only).';
comment on column public.products.bot_notes is 'Selling points, objection handling, usage — read by the WhatsApp bot only.';

-- 6. Orders: bot orders and the phone-confirmation queue.
alter table public.orders
  add column if not exists wa_conversation_id uuid references public.wa_conversations (id) on delete set null,
  add column if not exists delivery_area text,
  add column if not exists delivery_address text,
  add column if not exists call_outcome text,
  add column if not exists call_attempts integer not null default 0,
  add column if not exists last_call_attempt_at timestamptz;

alter table public.orders drop constraint if exists orders_call_outcome_check;
alter table public.orders add constraint orders_call_outcome_check
  check (call_outcome is null or call_outcome in ('no_answer'));

create index if not exists orders_wa_conversation_idx on public.orders (wa_conversation_id) where wa_conversation_id is not null;

comment on column public.orders.wa_conversation_id is 'WhatsApp conversation the bot created this order from (source manual, channel whatsapp).';
comment on column public.orders.call_outcome is 'Last confirmation-call outcome while the order is still pending: no_answer (status stays pending).';

-- 7. LeadSubmitted per conversation (sent when the customer gives an area).
alter table public.meta_lead_submitted
  add column if not exists wa_conversation_id uuid references public.wa_conversations (id) on delete set null;

-- 8. One bot run per conversation: a lease.
create or replace function public.wa_bot_try_lock(p_conversation uuid, p_token uuid, p_lease_seconds integer)
returns boolean
language sql
security definer
set search_path = public, pg_temp
as $$
  with taken as (
    update public.wa_conversations c
    set bot_lock_token = p_token,
        bot_lock_until = now() + make_interval(secs => greatest(p_lease_seconds, 5))
    where c.id = p_conversation
      and (c.bot_lock_until is null or c.bot_lock_until < now() or c.bot_lock_token = p_token)
    returning 1
  )
  select exists (select 1 from taken);
$$;

create or replace function public.wa_bot_unlock(p_conversation uuid, p_token uuid)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  update public.wa_conversations c
  set bot_lock_token = null, bot_lock_until = null
  where c.id = p_conversation and c.bot_lock_token = p_token;
$$;

-- 9. Cost per day for the admin widget (Nouakchott = UTC).
create or replace function public.bot_cost_by_day(p_days integer)
returns table (day date, runs bigint, live_runs bigint, input_tokens bigint, output_tokens bigint,
               cache_read_tokens bigint, cache_write_tokens bigint, cost_usd numeric)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select (r.created_at at time zone 'UTC')::date as day,
         count(*), count(*) filter (where not r.dry_run),
         sum(r.input_tokens)::bigint, sum(r.output_tokens)::bigint,
         sum(r.cache_read_tokens)::bigint, sum(r.cache_write_tokens)::bigint,
         round(sum(r.cost_usd), 4)
  from public.bot_runs r
  where r.created_at >= (now() at time zone 'UTC')::date - greatest(least(p_days, 90), 1) + 1
  group by 1
  order by 1 desc;
$$;

-- 10. What the wa-bot Edge Function reads, one round trip each.

-- The products the bot may sell: local-operations, owned, not deleted, bot_enabled.
create or replace function public.wa_bot_catalog()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(x order by x.sort, x.name_ar), '[]'::jsonb)
  from (
    select p.id, p.name_ar, nullif(btrim(p.name_fr), '') as name_fr,
           coalesce(p.discount_price, p.price) as price,
           case when p.discount_price is not null and p.discount_price < p.price then p.price end as old_price,
           p.currency,
           left(nullif(btrim(p.description_ar), ''), 800) as description,
           nullif(btrim(p.bot_notes), '') as bot_notes,
           coalesce(nullif(btrim(p.bot_image_url), ''), case when p.media_type = 'image' then nullif(btrim(p.media_url), '') end) as image_url,
           p.bot_sort_order as sort
    from public.products p
    join public.countries c on c.id = p.country_id
    where p.bot_enabled and p.deleted_at is null and p.fulfillment_type = 'owned' and c.has_local_operations
  ) x;
$$;

create or replace function public.wa_bot_rules_active()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'title', r.title, 'content', r.content, 'category', r.category)
                            order by r.sort_order, r.created_at), '[]'::jsonb)
  from public.bot_rules r
  where r.is_active and r.deleted_at is null;
$$;

-- Eligibility and freshness checks (cheap; called before and after the debounce and before sending).
create or replace function public.wa_bot_latest(p_conversation uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'mode', c.mode, 'human_until', c.human_until,
      'opted_out', c.opted_out, 'bot_last_input_at', c.bot_last_input_at, 'language', c.language),
    'last_customer_at', (select max(m.sent_at) from public.wa_messages m
                         where m.conversation_id = c.id and m.direction = 'in' and not m.is_history),
    'last_staff_at', (select max(m.sent_at) from public.wa_messages m
                      where m.conversation_id = c.id and m.sender = 'staff' and not m.is_history))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;

-- Everything one bot run needs: settings, conversation, rules, catalog, newest messages (oldest first).
create or replace function public.wa_bot_context(p_conversation uuid, p_history integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'conversation', jsonb_build_object(
      'id', c.id, 'wa_id', c.wa_id, 'wa_user_id', c.wa_user_id, 'customer_name', c.customer_name,
      'language', c.language, 'mode', c.mode, 'human_until', c.human_until, 'opted_out', c.opted_out,
      'area', c.area, 'ctwa_clid', c.ctwa_clid, 'ad_referral_at', c.ad_referral_at,
      'lead_submitted_sent', c.lead_submitted_sent, 'bot_last_input_at', c.bot_last_input_at,
      'ad_headline', c.ad_source->>'headline'),
    'rules', public.wa_bot_rules_active(),
    'products', public.wa_bot_catalog(),
    'messages', coalesce((
      select jsonb_agg(to_jsonb(x) order by x.sent_at, x.id)
      from (
        select m.id, m.direction, m.sender, m.type, m.text, m.media_path, m.media_mime, m.media_status, m.sent_at, m.is_history
        from public.wa_messages m
        where m.conversation_id = c.id
        order by m.sent_at desc, m.id desc
        limit greatest(least(p_history, 60), 1)
      ) x), '[]'::jsonb))
  from public.wa_conversations c
  where c.id = p_conversation;
$$;

-- The test chat: settings, rules and catalog without a conversation.
create or replace function public.wa_bot_dry_context()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'settings', (select to_jsonb(s) from public.bot_settings s limit 1),
    'rules', public.wa_bot_rules_active(),
    'products', public.wa_bot_catalog());
$$;

-- The conversation fields the bot may change (only the keys present in p_patch).
create or replace function public.wa_bot_update_conversation(p_conversation uuid, p_patch jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_patch ? 'mode' and p_patch->>'mode' not in ('bot', 'human') then
    raise exception 'wa_bot_update_conversation: bad mode';
  end if;
  if p_patch ? 'language' and p_patch->>'language' is not null and p_patch->>'language' not in ('ar', 'fr') then
    raise exception 'wa_bot_update_conversation: bad language';
  end if;
  update public.wa_conversations c set
    mode = case when p_patch ? 'mode' then p_patch->>'mode' else c.mode end,
    human_until = case when p_patch ? 'human_until' then (p_patch->>'human_until')::timestamptz else c.human_until end,
    needs_attention = case when p_patch ? 'needs_attention' then (p_patch->>'needs_attention')::boolean else c.needs_attention end,
    attention_reason = case when p_patch ? 'attention_reason' then left(p_patch->>'attention_reason', 300) else c.attention_reason end,
    attention_at = case when p_patch ? 'needs_attention' and (p_patch->>'needs_attention')::boolean then now()
                        when p_patch ? 'needs_attention' then null else c.attention_at end,
    opted_out = case when p_patch ? 'opted_out' then (p_patch->>'opted_out')::boolean else c.opted_out end,
    opted_out_at = case when p_patch ? 'opted_out' and (p_patch->>'opted_out')::boolean and not c.opted_out then now()
                        else c.opted_out_at end,
    area = case when p_patch ? 'area' then left(nullif(btrim(p_patch->>'area'), ''), 200) else c.area end,
    language = case when p_patch ? 'language' then p_patch->>'language' else c.language end,
    lead_submitted_sent = case when p_patch ? 'lead_submitted_sent' then (p_patch->>'lead_submitted_sent')::boolean else c.lead_submitted_sent end,
    bot_last_input_at = case when p_patch ? 'bot_last_input_at'
                             then greatest(coalesce(c.bot_last_input_at, '-infinity'::timestamptz), (p_patch->>'bot_last_input_at')::timestamptz)
                             else c.bot_last_input_at end,
    updated_at = now()
  where c.id = p_conversation;
end;
$$;

-- One run row, and the bot's outbound messages linked to it, in one call.
create or replace function public.wa_bot_record_run(p_run jsonb, p_message_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  insert into public.bot_runs (
    id, conversation_id, dry_run, trigger_message_id, model, effort, outcome, skip_reason,
    model_calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd,
    latency_ms, tool_calls, stop_reason, error
  )
  select coalesce(r.id, gen_random_uuid()), r.conversation_id, coalesce(r.dry_run, false), r.trigger_message_id,
         r.model, r.effort, r.outcome, left(r.skip_reason, 200),
         coalesce(r.model_calls, 0), coalesce(r.input_tokens, 0), coalesce(r.output_tokens, 0),
         coalesce(r.cache_read_tokens, 0), coalesce(r.cache_write_tokens, 0), coalesce(r.cost_usd, 0),
         r.latency_ms,
         case when jsonb_typeof(p_run->'tool_calls') = 'array' then p_run->'tool_calls' else '[]'::jsonb end,
         left(r.stop_reason, 100), left(r.error, 2000)
  from jsonb_populate_record(null::public.bot_runs, p_run - 'tool_calls') r
  returning id into v_id;

  if p_message_ids is not null and cardinality(p_message_ids) > 0 then
    update public.wa_messages set bot_run_id = v_id where id = any (p_message_ids);
  end if;
  return v_id;
end;
$$;

-- 11. RLS: read for the bot managers; all writes through server actions / Edge Functions.
alter table public.bot_settings enable row level security;
alter table public.bot_rules enable row level security;
alter table public.bot_rules_history enable row level security;
alter table public.bot_runs enable row level security;

drop policy if exists "bot_settings_select" on public.bot_settings;
create policy "bot_settings_select" on public.bot_settings for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
drop policy if exists "bot_rules_select" on public.bot_rules;
create policy "bot_rules_select" on public.bot_rules for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
drop policy if exists "bot_rules_history_select" on public.bot_rules_history;
create policy "bot_rules_history_select" on public.bot_rules_history for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));
drop policy if exists "bot_runs_select" on public.bot_runs;
create policy "bot_runs_select" on public.bot_runs for select to authenticated
  using ((select public.has_panel_permission('manage_whatsapp_bot')));

revoke all on public.bot_settings, public.bot_rules, public.bot_rules_history, public.bot_runs from anon, authenticated;
grant select on public.bot_settings, public.bot_rules, public.bot_rules_history, public.bot_runs to authenticated;
grant all on public.bot_settings, public.bot_rules, public.bot_rules_history, public.bot_runs to service_role;

revoke execute on function public.wa_bot_try_lock(uuid, uuid, integer) from anon, authenticated, public;
revoke execute on function public.wa_bot_unlock(uuid, uuid) from anon, authenticated, public;
revoke execute on function public.bot_cost_by_day(integer) from anon, authenticated, public;
revoke execute on function public.bot_rules_log_history() from anon, authenticated, public;
revoke execute on function public.wa_bot_catalog() from anon, authenticated, public;
revoke execute on function public.wa_bot_rules_active() from anon, authenticated, public;
revoke execute on function public.wa_bot_latest(uuid) from anon, authenticated, public;
revoke execute on function public.wa_bot_context(uuid, integer) from anon, authenticated, public;
revoke execute on function public.wa_bot_dry_context() from anon, authenticated, public;
revoke execute on function public.wa_bot_update_conversation(uuid, jsonb) from anon, authenticated, public;
revoke execute on function public.wa_bot_record_run(jsonb, uuid[]) from anon, authenticated, public;
grant execute on function public.wa_bot_record_run(jsonb, uuid[]) to service_role;
grant execute on function public.wa_bot_catalog() to service_role;
grant execute on function public.wa_bot_rules_active() to service_role;
grant execute on function public.wa_bot_latest(uuid) to service_role;
grant execute on function public.wa_bot_context(uuid, integer) to service_role;
grant execute on function public.wa_bot_dry_context() to service_role;
grant execute on function public.wa_bot_update_conversation(uuid, jsonb) to service_role;
grant execute on function public.wa_bot_try_lock(uuid, uuid, integer) to service_role;
grant execute on function public.wa_bot_unlock(uuid, uuid) to service_role;
grant execute on function public.bot_cost_by_day(integer) to service_role;
