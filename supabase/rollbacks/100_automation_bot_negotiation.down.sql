-- Down for 100_automation_bot_negotiation.sql. The rule snapshots in
-- bot_rules_history are kept (history is never deleted).
drop function if exists public.wa_negotiation_agreed_price(uuid, uuid);
drop function if exists public.wa_negotiation_save(uuid, uuid, integer, boolean, numeric);
drop function if exists public.wa_negotiation_quote(uuid, uuid);
drop table if exists public.wa_negotiations;
alter table public.automation_settings drop column if exists negotiation_rule_text;
alter table public.automation_settings drop column if exists negotiation_rule_patches;
alter table public.products drop constraint if exists products_bot_last_price_check;
alter table public.products drop column if exists bot_last_price;
