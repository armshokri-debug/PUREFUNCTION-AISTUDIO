-- Phase 1 assertions on synthetic accounts. Run as the database owner after the
-- fixture and the proposal. Any failed expectation raises and fails the run.
\set ON_ERROR_STOP on
begin;

-- Only synthetic rows, only in this disposable database: start from a clean slate
-- so the same file can run again after a rollback and re-application.
delete from private.audit_events where client_id in ('client-a','client-b');
delete from private.program_versions where program_id in ('tpl-new');
delete from public.workouts where id = 'wo-new';
delete from public.coach_notes_secure where id like 'note-new%';
delete from public.program_templates where id = 'tpl-new';
delete from private.org_guidelines;
update public.org_members set deactivated_at = null;

do $structure$
begin
  if to_regclass('public.organizations') is null or to_regclass('public.locations') is null
     or to_regclass('public.org_members') is null or to_regclass('public.client_trainers') is null
     or to_regclass('private.audit_events') is null or to_regclass('private.program_versions') is null
  then raise exception 'Phase 1 objects missing'; end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema='public' and table_name='clients' and column_name='organization_id' and is_nullable='NO')
  then raise exception 'clients.organization_id missing or nullable'; end if;
  if exists (select 1 from public.clients where organization_id is null)
  then raise exception 'a client has no organization after backfill'; end if;
  if (select count(*) from public.client_trainers where assignment_role='primary') <> 2
  then raise exception 'backfill did not create one primary grant per client'; end if;
end $structure$;

/* ---------------- trainer A: authorized for client A only ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
select set_config('request.jwt.claim.role','authenticated',true);

do $trainer$
declare org uuid;
begin
  if not private.pf_can_read_client('client-a') then raise exception 'A cannot read its client'; end if;
  if private.pf_can_read_client('client-b') then raise exception 'A can read another trainer client'; end if;
  if private.pf_can_manage_client('client-b') then raise exception 'A can manage another trainer client'; end if;
  if not private.pf_can_deliver_for_client('client-a') then raise exception 'A cannot deliver its client'; end if;

  begin
    insert into public.client_trainers (client_id,user_id,assignment_role)
      values ('client-b', auth.uid(), 'primary');
    raise exception 'A granted itself another client';
  exception when insufficient_privilege then null; end;

  select id into org from public.organizations limit 1;
  begin
    insert into public.org_members (user_id,organization_id,org_role)
      values (auth.uid(), org, 'owner');
    raise exception 'A escalated its membership';
  exception when insufficient_privilege then null; end;

  begin
    perform public.pf_owner_activity_report('2026-12-01','2026-12-31');
    raise exception 'A read the owner report';
  exception when insufficient_privilege then null; end;

  begin
    perform public.pf_save_org_guideline(gen_random_uuid(),'Synthetic','Owner only');
    raise exception 'A wrote an owner guideline';
  exception when insufficient_privilege then null; end;

  begin
    insert into public.organizations (name) values ('Forged organization');
    raise exception 'A created an organization';
  exception when insufficient_privilege then null; end;
end $trainer$;

/* A supplied actor is overwritten by the server identity. */
insert into public.workouts (id, client_id, date, data, author_id, delivered_by)
values ('wo-new','client-a','2030-01-01','{"status":"planned"}',
        '00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000003');
reset role;

do $attribution$
begin
  if (select author_id from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'author was not server-set on insert'; end if;
  if (select updated_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'updated_by was not server-set on insert'; end if;
  if (select delivered_by from public.workouts where id='wo-new') is not null
  then raise exception 'delivered_by was accepted from the browser'; end if;
end $attribution$;

/* Trainer B edits the same row: the author stays, the update actor moves. */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
update public.workouts set data='{"status":"completed"}' where id='wo-new';
reset role;

do $handover$
begin
  if (select author_id from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'author changed on update'; end if;
  if (select updated_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000003'
  then raise exception 'update actor not recorded'; end if;
  if (select delivered_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000003'
  then raise exception 'delivering trainer not recorded on completion'; end if;
end $handover$;

/* ---------------- audit trail ---------------- */
do $audit$
declare rows int;
begin
  -- The fixture inserted client-a before the trigger existed, so the trail starts
  -- with this workout's insert and update.
  select count(*) into rows from private.audit_events where client_id='client-a';
  if rows < 2 then raise exception 'audit rows missing for insert and update (%)', rows; end if;
  if not exists (select 1 from private.audit_events where subject='workouts' and action='insert' and client_id='client-a')
  then raise exception 'insert is not audited'; end if;
  if not exists (select 1 from private.audit_events where subject='workouts' and action='update' and client_id='client-a')
  then raise exception 'update is not audited'; end if;
  if exists (select 1 from private.audit_events
             where changed_fields && array['planned','completed','Synthetic','Synthetic A']::text[])
  then raise exception 'audit recorded a document value instead of a field name'; end if;
  -- Every recorded change is a column name of the audited table.
  if exists (select 1 from private.audit_events a, unnest(a.changed_fields) f
             where f <> 'created' and f <> 'deleted'
               and not exists (select 1 from information_schema.columns c
                               where c.table_schema='public' and c.table_name=a.subject
                                 and c.column_name=f))
  then raise exception 'audit recorded something that is not a column name'; end if;
  if exists (select 1 from private.audit_events where actor_id is null)
  then raise exception 'an audit row has no actor'; end if;
end $audit$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $audit_guard$
begin
  begin
    update private.audit_events set action='tampered';
    raise exception 'A changed the audit trail';
  exception when insufficient_privilege then null; end;
  begin
    delete from private.audit_events;
    raise exception 'A deleted the audit trail';
  exception when insufficient_privilege then null; end;
end $audit_guard$;
reset role;

/* ---------------- program versions on a real client program ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);

insert into public.program_templates (id, owner_id, data)
values ('tpl-new', auth.uid(), '{"name":"Synthetic","v":1}');
do $v1$ begin
  if (select version from public.program_templates where id='tpl-new') <> 1
  then raise exception 'new program is not version 1'; end if;
end $v1$;

do $v2$ declare next bigint; failed boolean := false;
begin
  next := public.pf_update_template_version('tpl-new',1,'{"name":"Synthetic","v":2}');
  if next <> 2 then raise exception 'expected version 2, got %', next; end if;
  begin
    perform public.pf_update_template_version('tpl-new',1,'{"name":"Synthetic","v":3}');
  exception when sqlstate 'PT409' then failed := true; end;
  if not failed then raise exception 'a stale version was accepted'; end if;
end $v2$;
reset role;

do $history$
begin
  if (select count(*) from private.program_versions where program_id='tpl-new') <> 2
  then raise exception 'program history is incomplete'; end if;
  if (select version from public.program_templates where id='tpl-new') <> 2
  then raise exception 'program version did not advance exactly once'; end if;
end $history$;

/* ---------------- deletion is audited ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
delete from public.workouts where id='wo-new';
reset role;

do $deletion$
begin
  if not exists (select 1 from private.audit_events where subject='workouts' and action='delete' and subject_id='wo-new')
  then raise exception 'workout deletion is not audited'; end if;
end $deletion$;

/* ---------------- deactivation takes effect on the next request ---------------- */
update public.org_members set deactivated_at = now()
 where user_id='00000000-0000-4000-8000-000000000002';

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $deactivated$
begin
  if private.pf_is_active_member() then raise exception 'a deactivated member is still active'; end if;
  if private.pf_can_read_client('client-a') then raise exception 'a deactivated trainer keeps helper access'; end if;
  if private.pf_can_manage_client('client-a') then raise exception 'a deactivated trainer keeps manage access'; end if;
  if (select count(*) from public.clients) = 0
  then raise exception 'legacy policy disappeared; that belongs to Phase 1b'; end if;
end $deactivated$;
reset role;

/* ---------------- owner path ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $owner$
declare report jsonb; gid uuid;
begin
  if not private.pf_is_org_owner(null) then raise exception 'head coach is not the owner'; end if;
  if not private.pf_can_read_client('client-b') then raise exception 'owner cannot read client B'; end if;
  report := public.pf_owner_activity_report('2026-12-01','2026-12-31');
  if (report->>'clients')::int <> 2 then raise exception 'owner report counts wrong'; end if;
  gid := public.pf_save_org_guideline(gen_random_uuid(),'Progression','Add load only at the top of the range.');
  if gid is null then raise exception 'owner could not save a guideline'; end if;
  if jsonb_array_length(public.pf_org_guidelines()) <> 1 then raise exception 'guidelines not listed'; end if;
end $owner$;
reset role;

commit;
select 'PASS phase 1 assertions' as result;
