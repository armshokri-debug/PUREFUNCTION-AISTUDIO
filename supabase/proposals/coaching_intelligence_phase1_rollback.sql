-- Rollback for supabase/proposals/coaching_intelligence_phase1.sql.
-- Restores the verified Production definitions. Documents are untouched; the only
-- values lost are the added columns (organization, location, attribution, version)
-- and the audit/version history created after the migration.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

/* 1. The six replaced policies go back to their verified definitions. */
DROP POLICY IF EXISTS "clients read" ON public.clients;
CREATE POLICY "clients read" ON public.clients FOR SELECT TO authenticated
  USING ((private.is_coach() AND coach_id = (SELECT auth.uid())) OR id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "clients insert" ON public.clients;
CREATE POLICY "clients insert" ON public.clients FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.basic_is_coach()) AND coach_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "clients update" ON public.clients;
CREATE POLICY "clients update" ON public.clients FOR UPDATE TO authenticated
  USING ((SELECT private.can_manage_client(id)) OR id = (SELECT private.my_client_id()))
  WITH CHECK ((SELECT private.can_manage_client(id)) OR id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "clients delete" ON public.clients;
CREATE POLICY "clients delete" ON public.clients FOR DELETE TO authenticated
  USING ((SELECT private.can_manage_client(id)));

DROP POLICY IF EXISTS "workouts read" ON public.workouts;
CREATE POLICY "workouts read" ON public.workouts FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.clients c WHERE c.id = client_id AND c.coach_id = (SELECT auth.uid()))
         OR client_id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "workouts insert" ON public.workouts;
CREATE POLICY "workouts insert" ON public.workouts FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "workouts update" ON public.workouts;
CREATE POLICY "workouts update" ON public.workouts FOR UPDATE TO authenticated
  USING ((SELECT private.can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()))
  WITH CHECK ((SELECT private.can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "workouts delete" ON public.workouts;
CREATE POLICY "workouts delete" ON public.workouts FOR DELETE TO authenticated
  USING ((SELECT private.can_manage_client(client_id)));

/* 2. Phase 1 policies on new and extended tables. */
DROP POLICY IF EXISTS "organizations member read" ON public.organizations;
DROP POLICY IF EXISTS "organizations owner write" ON public.organizations;
DROP POLICY IF EXISTS "locations member read" ON public.locations;
DROP POLICY IF EXISTS "locations owner write" ON public.locations;
DROP POLICY IF EXISTS "locations owner update" ON public.locations;
DROP POLICY IF EXISTS "org members self read" ON public.org_members;
DROP POLICY IF EXISTS "org members owner insert" ON public.org_members;
DROP POLICY IF EXISTS "org members owner update" ON public.org_members;
DROP POLICY IF EXISTS "assignments own read" ON public.coach_client_assignments;
DROP POLICY IF EXISTS "assignments owner insert" ON public.coach_client_assignments;
DROP POLICY IF EXISTS "assignments owner update" ON public.coach_client_assignments;

/* 3. Triggers before their functions. */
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
DROP TABLE IF EXISTS public.locations;
DROP TABLE IF EXISTS public.organizations;

ALTER TABLE IF EXISTS public.clients DROP CONSTRAINT IF EXISTS clients_organization_fk;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS organization_id;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS location_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS author_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS delivered_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS version;

/* 6. The extended assignment table goes back to its verified shape. */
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

/* private.can_manage_client, private.my_client_id, private.basic_is_coach,
 * private.is_coach, private.has_profile, private.assign_new_client,
 * public.pf_transfer_team_client, public.pf_update_program_template and
 * public.save_workout_results_secure are untouched: Phase 1 only reuses them. */
