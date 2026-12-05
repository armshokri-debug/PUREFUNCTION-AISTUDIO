-- Phase 1 assertions against the verified Production posture, on synthetic
-- accounts in a disposable database. Any failed expectation fails the run.
\set ON_ERROR_STOP on
begin;

delete from private.audit_events;
delete from private.program_versions;
delete from public.workouts where id = 'wo-new';
delete from public.program_templates where id = 'tpl-new';
delete from private.org_guidelines;
update public.org_members set deactivated_at = null;

do $structure$
begin
  if to_regclass('public.organizations') is null or to_regclass('public.locations') is null
     or to_regclass('public.org_members') is null
  then raise exception 'Phase 1 organization tables missing'; end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema='public' and table_name='coach_client_assignments'
                   and column_name='assignment_role' and is_nullable='NO')
  then raise exception 'assignment role column missing'; end if;
  if exists (select 1 from public.clients where organization_id is null)
  then raise exception 'a client has no organization after backfill'; end if;
  if (select count(*) from public.coach_client_assignments where assignment_role='primary') <> 2
  then raise exception 'existing assignment rows were not backfilled as primary'; end if;
end $structure$;

/* ---------------- verified posture: already coach-scoped ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $own$
begin
  if not private.pf_can_read_client('client-a') then raise exception 'A cannot read its own client'; end if;
  if private.pf_can_read_client('client-b') then raise exception 'A reads another coach client'; end if;
  if private.pf_can_manage_client('client-b') then raise exception 'A manages another coach client'; end if;
  if not private.pf_can_deliver_for_client('client-a') then raise exception 'A cannot deliver its client'; end if;
end $own$;
reset role;

/* ---------------- extension: a granted trainer gains one client ---------------- */
insert into public.coach_client_assignments (coach_id, client_id, assignment_role, granted_by)
values ('00000000-0000-4000-8000-000000000003', 'client-a', 'delivering',
        '00000000-0000-4000-8000-000000000001');

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $granted$
begin
  if not private.pf_can_read_client('client-a') then raise exception 'granted trainer cannot read'; end if;
  if private.pf_can_manage_client('client-a') then raise exception 'delivering trainer can manage'; end if;
  if not private.pf_can_deliver_for_client('client-a') then raise exception 'delivering trainer cannot deliver'; end if;
  if not private.pf_can_read_client('client-b') then raise exception 'trainer lost their own client'; end if;
end $granted$;
reset role;

/* ---------------- privilege escalation is refused ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $escalation$
declare org uuid;
begin
  select id into org from public.organizations limit 1;
  begin
    insert into public.org_members (user_id,organization_id,org_role) values (auth.uid(),org,'owner');
    raise exception 'trainer escalated membership';
  exception when insufficient_privilege then null; end;
  begin
    perform public.pf_save_org_guideline(gen_random_uuid(),'Synthetic','Owner only');
    raise exception 'trainer wrote an owner guideline';
  exception when insufficient_privilege then null; end;
  begin
    perform public.pf_owner_activity_report('2026-12-01','2026-12-31');
    raise exception 'trainer read the owner report';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.coach_client_assignments (coach_id,client_id,assignment_role)
      values (auth.uid(),'client-b','primary');
    raise exception 'trainer granted itself another client';
  exception when insufficient_privilege then null; end;
  begin
    insert into public.organizations (name) values ('Forged organization');
    raise exception 'trainer created an organization';
  exception when insufficient_privilege then null; end;
end $escalation$;
reset role;

/* ---------------- attribution and audit ---------------- */
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
set local role authenticated;
insert into public.workouts (id, client_id, date, data, author_id, delivered_by)
values ('wo-new','client-a','2030-01-01','{"status":"planned","blocks":[]}',
        '00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000003');

do $attribution$
begin
  if (select author_id from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'author was not server-set on insert'; end if;
  if (select updated_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'update actor was not server-set on insert'; end if;
  if (select delivered_by from public.workouts where id='wo-new') is not null
  then raise exception 'delivered_by was accepted from the browser'; end if;
end $attribution$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $delivery$
declare revision timestamptz;
begin
  update public.workouts set data='{"status":"completed"}' where id='wo-new';
  if found then raise exception 'delivering trainer edited the prescription directly'; end if;
  select updated_at into revision from public.workouts where id='wo-new';
  perform public.save_workout_results_secure('wo-new','client-a',revision,'{"status":"completed","blocks":[]}');
end $delivery$;
reset role;

do $completion$
begin
  if (select author_id from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000002'
  then raise exception 'author changed on update'; end if;
  if (select updated_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000003'
  then raise exception 'update actor not recorded'; end if;
  if (select delivered_by from public.workouts where id='wo-new') <> '00000000-0000-4000-8000-000000000003'
  then raise exception 'delivering trainer not recorded on completion'; end if;
end $completion$;

do $audit$
begin
  if (select count(*) from private.audit_events where client_id='client-a') < 2
  then raise exception 'audit rows missing for insert and update'; end if;
  if exists (select 1 from private.audit_events where actor_id is null)
  then raise exception 'an audit row has no actor'; end if;
  if exists (select 1 from private.audit_events
              where changed_fields && array['planned','completed','Synthetic','Synthetic A']::text[])
  then raise exception 'audit recorded a document value instead of a field name'; end if;
  if exists (select 1 from private.audit_events a, unnest(a.changed_fields) f
             where f not in ('created','deleted')
               and not exists (select 1 from information_schema.columns c
                               where c.table_schema='public' and c.table_name=a.subject and c.column_name=f))
  then raise exception 'audit recorded something that is not a column name'; end if;
end $audit$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
do $tamper$
begin
  begin
    update private.audit_events set action='tampered';
    raise exception 'a coach changed the audit trail';
  exception when insufficient_privilege then null; end;
  begin
    delete from private.audit_events;
    raise exception 'a coach deleted the audit trail';
  exception when insufficient_privilege then null; end;
end $tamper$;
delete from public.workouts where id='wo-new';
reset role;

do $deletion$
begin
  if not exists (select 1 from private.audit_events
                 where subject='workouts' and action='delete' and subject_id='wo-new')
  then raise exception 'workout deletion is not audited'; end if;
end $deletion$;

/* ---------------- program versions and safe concurrency ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
insert into public.program_templates (id, owner_id, data)
values ('tpl-new', auth.uid(), '{"id":"tpl-new","scope":"week","createdAt":"2026-12-01","days":[],"name":"Synthetic","v":1}');

do $versions$
declare next bigint; refused boolean := false;
begin
  if (select version from public.program_templates where id='tpl-new') <> 1
  then raise exception 'a new program is not version 1'; end if;
  next := public.pf_update_template_version('tpl-new',1,'{"id":"tpl-new","scope":"week","createdAt":"2026-12-01","days":[],"name":"Synthetic","v":2}');
  if next <> 2 then raise exception 'the guarded edit did not advance to 2'; end if;
  begin
    perform public.pf_update_template_version('tpl-new',1,'{"id":"tpl-new","scope":"week","createdAt":"2026-12-01","days":[],"name":"Synthetic","v":3}');
  exception when sqlstate 'PT409' then refused := true; end;
  if not refused then raise exception 'a stale version was accepted'; end if;
end $versions$;
reset role;

do $history$
begin
  if (select count(*) from private.program_versions where program_id='tpl-new') <> 2
  then raise exception 'program history is incomplete'; end if;
  if (select version from public.program_templates where id='tpl-new') <> 2
  then raise exception 'the program version did not advance exactly once'; end if;
end $history$;

/* ---------------- owner path ---------------- */
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
do $owner$
declare report jsonb; gid uuid;
begin
  if not private.pf_is_org_owner(null) then raise exception 'the head coach is not the owner'; end if;
  if not private.pf_can_read_client('client-b') then raise exception 'the owner cannot read client B'; end if;
  report := public.pf_owner_activity_report('2026-12-01','2026-12-31');
  if (report->>'clients')::int <> 2 then raise exception 'the owner report counts wrong'; end if;
  gid := public.pf_save_org_guideline(gen_random_uuid(),'Progression','Add load only at the top of the range.');
  if gid is null then raise exception 'the owner could not save a guideline'; end if;
  if jsonb_array_length(public.pf_org_guidelines()) <> 1 then raise exception 'guidelines are not listed'; end if;
end $owner$;
reset role;

/* Storage follows the same client scope and never grants delivery-only access. */
insert into storage.objects (bucket_id,name) values ('client-videos','client-a/video.webm');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $storage$
begin
  if exists (select 1 from storage.objects) then raise exception 'delivery grant exposed Storage'; end if;
end $storage$;
reset role;
update public.coach_client_assignments set assignment_role='contributing'
  where client_id='client-a' and coach_id='00000000-0000-4000-8000-000000000003';
set local role authenticated;
do $contribution$
begin
  if (select count(*) from storage.objects) <> 1 then raise exception 'contributor lacks scoped Storage'; end if;
  update public.clients set data=jsonb_set(data,'{goals}','[]') where id='client-a';
  if not found then raise exception 'contributor cannot edit shared goals'; end if;
  delete from public.clients where id='client-a';
  if found then raise exception 'contributor deleted another coach client'; end if;
  begin
    perform public.pf_update_template_version('tpl-a',1,'{}');
    raise exception 'trainer wrote another coach template';
  exception when insufficient_privilege then null; end;
end $contribution$;
reset role;

/* ---------------- deactivation ---------------- */
update public.org_members set deactivated_at = now()
 where user_id = '00000000-0000-4000-8000-000000000003';

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
do $deactivated$
begin
  if private.pf_is_active_member() then raise exception 'a deactivated member is still active'; end if;
  if private.pf_can_manage_client('client-a') then raise exception 'a deactivated trainer keeps manage access'; end if;
  if exists (select 1 from public.clients) then raise exception 'deactivated trainer can still see client rows'; end if;
end $deactivated$;
reset role;


-- The legacy transfer promotes an existing grantee without dropping other trainers.
update public.org_members set deactivated_at=null;
insert into public.coach_client_assignments (coach_id,client_id,assignment_role)
values ('00000000-0000-4000-8000-000000000001','client-a','contributing');
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
select public.pf_transfer_team_client('client-a','00000000-0000-4000-8000-000000000002',
  '00000000-0000-4000-8000-000000000003');
reset role;
do $transfer$
begin
  if (select count(*) from public.coach_client_assignments where client_id='client-a') <> 2
     or not exists (select 1 from public.coach_client_assignments where client_id='client-a' and
       coach_id='00000000-0000-4000-8000-000000000003' and assignment_role='primary')
     or not exists (select 1 from public.coach_client_assignments where client_id='client-a' and
       coach_id='00000000-0000-4000-8000-000000000001' and assignment_role='contributing') then
    raise exception 'transfer removed shared access or failed to promote the new primary';
  end if;
end $transfer$;

/* ---------------- realtime publication ---------------- */
do $publication$
begin
  if exists (select 1 from pg_publication_tables where pubname='supabase_realtime'
              and schemaname='public' and tablename in ('clients','workouts','coach_messages','referrals')) then
    raise exception 'a client-owned table is still published to Realtime';
  end if;
end $publication$;

rollback;
select 'PASS phase 1 assertions' as result;
