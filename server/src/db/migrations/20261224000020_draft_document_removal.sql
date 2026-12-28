-- Claimants can remove a document from their own draft claim (December 24, 2026).
--
-- A document's versions, the Beacon AI runs that scanned it and the auto-pilot
-- actions that mention it are append-only, so the rows a document removal has
-- to touch were all refused. The API's draft-document removal sets
-- app.document_removal for its own transaction only; inside it, and only then:
--   - document_versions and ai_runs rows may be deleted (the service deletes
--     only those of the document being removed, on a draft claim), and
--   - an autopilot_actions row may have its document_id cleared by the
--     foreign key, with every other column unchanged.
-- Outside that transaction every protection is exactly as before.

create or replace function public.document_removal_in_progress() returns boolean
language sql stable as $$
  select coalesce(current_setting('app.document_removal', true), 'off') = 'on'
$$;

create or replace function public.prevent_modification_except_document_removal() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' and public.document_removal_in_progress() then
    return old;
  end if;
  raise exception 'IMMUTABLE_RECORD: % rows cannot be modified or deleted', tg_table_name using errcode = 'P0001';
end;
$$;

drop trigger if exists document_versions_final on public.document_versions;
create trigger document_versions_final before delete on public.document_versions
  for each row execute function public.prevent_modification_except_document_removal();

drop trigger if exists ai_runs_no_delete on public.ai_runs;
create trigger ai_runs_no_delete before delete on public.ai_runs
  for each row execute function public.prevent_modification_except_document_removal();

create or replace function public.autopilot_actions_protect() returns trigger
language plpgsql as $$
begin
  if tg_op = 'UPDATE' and public.document_removal_in_progress()
     and old.document_id is not null and new.document_id is null
     and (to_jsonb(new) - 'document_id') = (to_jsonb(old) - 'document_id') then
    return new;
  end if;
  raise exception 'IMMUTABLE_RECORD: % rows cannot be modified or deleted', tg_table_name using errcode = 'P0001';
end;
$$;

drop trigger if exists autopilot_actions_immutable on public.autopilot_actions;
create trigger autopilot_actions_immutable before update or delete on public.autopilot_actions
  for each row execute function public.autopilot_actions_protect();
