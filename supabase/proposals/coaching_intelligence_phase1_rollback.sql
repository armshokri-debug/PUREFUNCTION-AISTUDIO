-- Rollback for supabase/proposals/coaching_intelligence_phase1.sql.
-- Restores the pre-Phase-1 shape. Applied documents are untouched; the only
-- values lost are the added columns (organization, location, attribution,
-- version) and the audit/version history created after the migration.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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

DROP FUNCTION IF EXISTS public.pf_update_template_version(text, bigint, jsonb);
DROP FUNCTION IF EXISTS public.pf_owner_activity_report(date, date);
DROP FUNCTION IF EXISTS public.pf_save_org_guideline(uuid, text, text);
DROP FUNCTION IF EXISTS public.pf_org_guidelines();

DROP POLICY IF EXISTS "client trainers own read" ON public.client_trainers;
DROP POLICY IF EXISTS "client trainers owner insert" ON public.client_trainers;
DROP POLICY IF EXISTS "client trainers owner update" ON public.client_trainers;
DROP POLICY IF EXISTS "org members self read" ON public.org_members;
DROP POLICY IF EXISTS "org members owner insert" ON public.org_members;
DROP POLICY IF EXISTS "org members owner update" ON public.org_members;
DROP POLICY IF EXISTS "locations member read" ON public.locations;
DROP POLICY IF EXISTS "locations owner write" ON public.locations;
DROP POLICY IF EXISTS "locations owner update" ON public.locations;
DROP POLICY IF EXISTS "organizations member read" ON public.organizations;
DROP POLICY IF EXISTS "organizations owner write" ON public.organizations;

ALTER TABLE IF EXISTS public.clients DROP CONSTRAINT IF EXISTS clients_owner_grant_fk;
ALTER TABLE IF EXISTS public.clients DROP CONSTRAINT IF EXISTS clients_organization_fk;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS organization_id;
ALTER TABLE IF EXISTS public.clients DROP COLUMN IF EXISTS location_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS author_id;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.workouts DROP COLUMN IF EXISTS delivered_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS updated_by;
ALTER TABLE IF EXISTS public.program_templates DROP COLUMN IF EXISTS version;

/* Dependent private objects first: they reference organizations and clients. */
DROP TABLE IF EXISTS private.audit_events;
DROP TABLE IF EXISTS private.program_versions;
DROP TABLE IF EXISTS private.org_guidelines;

DROP TABLE IF EXISTS public.client_trainers;
DROP TABLE IF EXISTS public.org_members;
DROP TABLE IF EXISTS public.locations;
DROP TABLE IF EXISTS public.organizations;

DROP FUNCTION IF EXISTS private.pf_is_org_owner(uuid);
DROP FUNCTION IF EXISTS private.pf_is_active_member();
DROP FUNCTION IF EXISTS private.pf_can_read_client(text);
DROP FUNCTION IF EXISTS private.pf_can_manage_client(text);
DROP FUNCTION IF EXISTS private.pf_can_deliver_for_client(text);
DROP FUNCTION IF EXISTS private.pf_org_of_client(text);
DROP FUNCTION IF EXISTS private.pf_org_of_user(uuid);
DROP FUNCTION IF EXISTS private.coach_id_of_client(text);

/* The existing coach-wide policies were never replaced, so nothing is restored. */
