-- Down for 102_automation_fixes_language_interior.sql. Rule snapshots in
-- bot_rules_history are kept (history is never deleted). The rule sentences
-- are put back (only where the new sentence is still there, unedited).
do $$
declare
  e record;
begin
  for e in select * from public.automation_rule_edits where migration = '102' and applied_at is not null order by id desc loop
    update public.bot_rules set content = replace(content, e.replace, e.find), updated_at = now()
     where deleted_at is null and title = e.rule_title and strpos(content, e.replace) > 0;
  end loop;
end;
$$;
drop table if exists public.automation_rule_edits;
drop function if exists public.automation_conversation_brief(uuid);
-- automation_after_agent_transition: re-run its definition from 099_automation_agents_dispatch.sql.
