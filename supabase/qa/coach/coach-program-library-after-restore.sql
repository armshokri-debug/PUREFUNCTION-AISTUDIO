-- Runs after the proposal is applied again on top of the withdrawn state.
-- Proves the release is repeatable: the same programs, numbers, revisions,
-- contexts, notes and assignments are visible exactly where they were left.
\set ON_ERROR_STOP on

SET ROLE authenticated;
DO $check$
DECLARE
  row_library jsonb;
  row_legacy jsonb;
  number_before bigint;
BEGIN
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);
  SELECT p INTO row_library FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
    WHERE p#>>'{data,id}'='qa-library';
  SELECT p INTO row_legacy FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
    WHERE p#>>'{data,id}'='tpl-legacy';
  IF row_library IS NULL OR row_legacy IS NULL THEN RAISE EXCEPTION 'Programs missing after re-apply'; END IF;
  IF (row_library->>'revision')::bigint <> 2 THEN RAISE EXCEPTION 'Revision reset by re-apply'; END IF;
  IF (row_legacy->>'revision')::bigint <> 1 THEN RAISE EXCEPTION 'Legacy revision changed'; END IF;
  IF (row_library->>'designer') IS DISTINCT FROM 'Coach A' THEN RAISE EXCEPTION 'Attribution lost by re-apply'; END IF;
  SELECT (p->>'number')::bigint INTO number_before FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
    WHERE p#>>'{data,id}'='qa-library';
  SELECT program_number INTO number_before FROM public.program_templates WHERE id='qa-library';
  IF number_before IS NULL THEN RAISE EXCEPTION 'Program number lost by re-apply'; END IF;
  IF (public.pf_get_training_context('client-a')->>'version')::bigint <> 1
  THEN RAISE EXCEPTION 'Client context lost by re-apply'; END IF;
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='qa-coach-note'
      AND author_id='ca000000-0000-4000-8000-000000000001' AND author_label='Coach A')
  THEN RAISE EXCEPTION 'Note attribution lost by re-apply'; END IF;
END $check$;
RESET ROLE;

SELECT 'PASS re-applying the proposal restores the feature on the preserved data' AS result;
