\set ON_ERROR_STOP on
-- The workflow has already committed a versioned program edit. Add a committed
-- audit event and revoked shared assignment, then compare complete JSON records.
UPDATE public.workouts SET data = data || '{"rollbackFixture":true}' WHERE id = 'wo-a-1';
INSERT INTO public.coach_client_assignments (coach_id, client_id, assignment_role, revoked_at)
VALUES ('00000000-0000-4000-8000-000000000003', 'client-a', 'contributing', statement_timestamp());

CREATE TEMP TABLE expected_phase1_archive AS
SELECT 'private.audit_events'::text AS relation, to_jsonb(a) AS record FROM private.audit_events a
UNION ALL SELECT 'private.program_versions', to_jsonb(v) FROM private.program_versions v
UNION ALL SELECT 'public.coach_client_assignments', to_jsonb(a) FROM public.coach_client_assignments a;

DO $check$
BEGIN
  IF (SELECT count(DISTINCT relation) FROM expected_phase1_archive) <> 3 THEN
    RAISE EXCEPTION 'rollback fixture missing audit, revisions or assignments';
  END IF;
END $check$;

\ir ../../proposals/coaching_intelligence_phase1_rollback.sql

DO $check$
BEGIN
  IF EXISTS (
    (SELECT relation, record FROM expected_phase1_archive)
    EXCEPT ALL
    (SELECT source_relation, record FROM private.phase1_rollback_archive)
  ) OR EXISTS (
    (SELECT source_relation, record FROM private.phase1_rollback_archive
      WHERE source_relation IN (SELECT relation FROM expected_phase1_archive))
    EXCEPT ALL
    (SELECT relation, record FROM expected_phase1_archive)
  ) THEN RAISE EXCEPTION 'rollback archive differs from the original records'; END IF;
  IF to_regclass('public.basic_one_coach_per_client') IS NULL OR
     EXISTS (SELECT 1 FROM public.coach_client_assignments WHERE client_id='client-a' AND coach_id='00000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'rollback did not restore the primary-only assignment model';
  END IF;
  IF has_table_privilege('authenticated', 'private.phase1_rollback_archive', 'SELECT')
     OR has_table_privilege('anon', 'private.phase1_rollback_archive', 'SELECT') THEN
    RAISE EXCEPTION 'rollback archive visible to an application role';
  END IF;
END $check$;
SELECT 'PASS exact audit, program-version and assignment archive after rollback';
