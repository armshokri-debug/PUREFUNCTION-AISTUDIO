-- Rollback for supabase/proposals/coaching_intelligence_phase1.sql.
-- Restores the verified baseline definitions and archives Phase 1 records in the
-- same transaction. The archive is private and does not restore access grants.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Freeze every archived relation before reading; otherwise a write could arrive
-- after its archive copy but before the corresponding DROP or ALTER.
LOCK TABLE public.clients, public.workouts, public.coach_notes_secure,
  public.program_templates, public.coach_client_assignments, public.organizations,
  public.locations, public.org_members, private.audit_events,
  private.program_versions, private.org_guidelines IN ACCESS EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS private.phase1_rollback_archive (
  run_id uuid NOT NULL,
  archived_at timestamptz NOT NULL,
  source_relation text NOT NULL,
  record jsonb NOT NULL
);
ALTER TABLE private.phase1_rollback_archive ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.phase1_rollback_archive FROM PUBLIC, anon, authenticated;
DO $archive$
DECLARE run uuid := gen_random_uuid();
        at_time timestamptz := statement_timestamp();
        source regclass;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'REVOKE ALL ON private.phase1_rollback_archive FROM service_role';
  END IF;

  FOREACH source IN ARRAY ARRAY[
    'private.audit_events'::regclass, 'private.program_versions'::regclass,
    'public.coach_client_assignments'::regclass, 'public.organizations'::regclass,
    'public.locations'::regclass, 'public.org_members'::regclass,
    'private.org_guidelines'::regclass
  ] LOOP
    EXECUTE format('INSERT INTO private.phase1_rollback_archive
      SELECT $1, $2, $3, to_jsonb(row) FROM %s row', source)
      USING run, at_time, (SELECT n.nspname || '.' || c.relname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = source);
  END LOOP;

  -- Archive only Phase 1 fields on legacy application tables.
  INSERT INTO private.phase1_rollback_archive
    SELECT run, at_time, 'public.clients', jsonb_build_object(
      'id', id, 'organization_id', organization_id, 'location_id', location_id)
    FROM public.clients
    UNION ALL SELECT run, at_time, 'public.workouts', jsonb_build_object(
      'id', id, 'author_id', author_id, 'updated_by', updated_by, 'delivered_by', delivered_by)
    FROM public.workouts
    UNION ALL SELECT run, at_time, 'public.program_templates', jsonb_build_object(
      'id', id, 'updated_by', updated_by, 'version', version)
    FROM public.program_templates;
END $archive$;


ALTER POLICY "clients scoped read" ON public.clients USING (((( SELECT private.basic_is_coach() AS basic_is_coach) AND (coach_id = ( SELECT auth.uid() AS uid))) OR (id = ( SELECT private.my_client_id() AS my_client_id))));
ALTER POLICY "workouts scoped read" ON public.workouts USING (((( SELECT private.basic_is_coach() AS basic_is_coach) AND (client_id IN ( SELECT c.id
   FROM clients c
  WHERE (c.coach_id = ( SELECT auth.uid() AS uid))))) OR (client_id = ( SELECT private.my_client_id() AS my_client_id))));
ALTER POLICY "clients scoped delete" ON public.clients USING (private.can_manage_client(id));
ALTER POLICY "workouts coach delete" ON public.workouts USING (private.can_manage_client(client_id));
ALTER POLICY "assignment own read" ON public.coach_client_assignments USING ((coach_id = ( SELECT auth.uid() AS uid)));
CREATE OR REPLACE FUNCTION private.can_manage_client(p_client_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.clients c WHERE c.id=p_client_id AND c.coach_id=auth.uid()
  );
$function$;
DO $guard$
DECLARE def text := pg_get_functiondef('public.save_workout_results_secure(text,text,timestamptz,jsonb)'::regprocedure);
        phase_guard text := 'IF auth.uid() IS NULL OR (p_client_id IS DISTINCT FROM private.my_client_id() AND NOT private.pf_can_deliver_for_client(p_client_id)) THEN';
BEGIN
  IF length(def) - length(replace(def, phase_guard, '')) <> length(phase_guard) THEN
    RAISE EXCEPTION 'Phase 1 workout RPC guard differs from rollback baseline' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(def, phase_guard, 'IF auth.uid() IS NULL OR p_client_id IS DISTINCT FROM private.my_client_id() THEN');
END $guard$;


DO $transfer$
DECLARE def text := pg_get_functiondef('public.pf_transfer_team_client(text,uuid,uuid)'::regprocedure);
        assignments text := $old$DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id AND coach_id=current_owner;
 INSERT INTO public.coach_client_assignments(coach_id,client_id,assignment_role)
 VALUES(p_new_coach_id,p_client_id,'primary')
 ON CONFLICT (coach_id,client_id) DO UPDATE SET assignment_role='primary', revoked_at=NULL;$old$;
        ownership text := $old$IF NOT private.pf_is_org_owner(private.pf_org_of_client(p_client_id)) THEN
  RAISE EXCEPTION 'Transfer requires the client organization owner' USING ERRCODE='42501';
 END IF;
 UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;$old$;
BEGIN
  IF length(def)-length(replace(def, assignments, '')) <> length(assignments)
     OR length(def)-length(replace(def, ownership, '')) <> length(ownership) THEN
    RAISE EXCEPTION 'Phase 1 transfer definition differs from approved baseline' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(replace(def, assignments, $new$DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id;
 INSERT INTO public.coach_client_assignments(coach_id,client_id) VALUES(p_new_coach_id,p_client_id);$new$), ownership, $new$UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;$new$);
END $transfer$;
/* 2. Phase 1 policies on new and extended tables. */
DROP POLICY IF EXISTS "organizations member read" ON public.organizations;
DROP POLICY IF EXISTS "organizations owner write" ON public.organizations;
DROP POLICY IF EXISTS "locations member read" ON public.locations;
DROP POLICY IF EXISTS "locations owner write" ON public.locations;
DROP POLICY IF EXISTS "locations owner update" ON public.locations;
DROP POLICY IF EXISTS "org members self read" ON public.org_members;
DROP POLICY IF EXISTS "org members owner insert" ON public.org_members;
DROP POLICY IF EXISTS "org members owner update" ON public.org_members;
DROP POLICY IF EXISTS "assignments owner insert" ON public.coach_client_assignments;
DROP POLICY IF EXISTS "assignments owner update" ON public.coach_client_assignments;

/* 3. Triggers before their functions. */
DROP TRIGGER phase1_client_organization ON public.clients;
DROP TRIGGER phase1_check_assignment ON public.coach_client_assignments;
DROP FUNCTION private.pf_set_client_organization();
DROP FUNCTION private.pf_check_assignment();
DROP TRIGGER IF EXISTS clients_audit ON public.clients;
DROP TRIGGER IF EXISTS workouts_audit ON public.workouts;
DROP TRIGGER IF EXISTS coach_notes_audit ON public.coach_notes_secure;
DROP TRIGGER IF EXISTS workouts_attribution ON public.workouts;
DROP TRIGGER IF EXISTS program_templates_attribution ON public.program_templates;
DROP TRIGGER IF EXISTS program_templates_version ON public.program_templates;

DROP FUNCTION IF EXISTS private.pf_audit();
DROP FUNCTION IF EXISTS private.pf_attribution();
DROP FUNCTION IF EXISTS private.pf_template_attribution();
DROP FUNCTION IF EXISTS private.pf_template_version();

/* 4. Phase 1 RPCs. */
DROP FUNCTION IF EXISTS public.pf_update_template_version(text,bigint,jsonb);
DROP FUNCTION IF EXISTS public.pf_owner_activity_report(date,date);
DROP FUNCTION IF EXISTS public.pf_save_org_guideline(uuid,text,text);
DROP FUNCTION IF EXISTS public.pf_org_guidelines();

/* 5. Dependent private tables before the public ones, then the columns. */
DROP TABLE IF EXISTS private.audit_events;
DROP TABLE IF EXISTS private.program_versions;
DROP TABLE IF EXISTS private.org_guidelines;
DROP TABLE IF EXISTS public.org_members;

ALTER TABLE IF EXISTS public.clients DROP CONSTRAINT IF EXISTS clients_organization_fk;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS organization_id;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS location_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS author_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS delivered_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS version;

DROP TABLE IF EXISTS public.locations;
DROP TABLE IF EXISTS public.organizations;

/* 6. The extended assignment table goes back to its verified shape. */
-- The baseline assignment relation represents the primary coach only.
-- Shared and revoked rows are retained in the private archive.
DELETE FROM public.coach_client_assignments a
USING public.clients c
WHERE c.id = a.client_id AND c.coach_id IS DISTINCT FROM a.coach_id;
DROP INDEX public.phase1_one_primary_coach_per_client;
CREATE UNIQUE INDEX basic_one_coach_per_client ON public.coach_client_assignments (client_id);
DROP INDEX IF EXISTS public.coach_client_assignments_client_idx;
DROP INDEX IF EXISTS public.coach_client_assignments_coach_idx;
ALTER TABLE IF EXISTS public.coach_client_assignments DROP COLUMN IF EXISTS revoked_at;
ALTER TABLE IF EXISTS public.coach_client_assignments DROP COLUMN IF EXISTS granted_at;
ALTER TABLE IF EXISTS public.coach_client_assignments DROP COLUMN IF EXISTS granted_by;
ALTER TABLE IF EXISTS public.coach_client_assignments DROP COLUMN IF EXISTS assignment_role;

/* 7. Phase 1 helpers. */
DROP FUNCTION IF EXISTS private.pf_can_deliver_for_client(text);
DROP FUNCTION IF EXISTS private.pf_can_manage_client(text);
DROP FUNCTION IF EXISTS private.pf_can_read_client(text);
DROP FUNCTION IF EXISTS private.pf_head_coach_email(uuid);
DROP FUNCTION IF EXISTS private.pf_is_org_owner(uuid);
DROP FUNCTION IF EXISTS private.pf_org_of_user(uuid);
DROP FUNCTION IF EXISTS private.pf_org_of_client(text);
DROP FUNCTION IF EXISTS private.pf_is_active_member();

/* 8. Realtime publication membership returns to its verified shape.
 * Recovery only: the restored membership re-exposes every client-owned table to
 * a joined subscriber, so it must never be applied to Production without the
 * owner's explicit approval and a replacement for the stream. */
DO $pub$
DECLARE name text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication p WHERE p.pubname = 'supabase_realtime') THEN
    FOREACH name IN ARRAY ARRAY['clients','workouts','coach_messages','referrals'] LOOP
      IF to_regclass('public.' || name) IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_publication_tables t
                          WHERE t.pubname = 'supabase_realtime' AND t.schemaname = 'public'
                            AND t.tablename = name) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', name);
      END IF;
    END LOOP;
  END IF;
END $pub$;

COMMIT;
