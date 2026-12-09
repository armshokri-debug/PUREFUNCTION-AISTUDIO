-- Runs after supabase/proposals/coach_program_library_withdraw.sql.
-- Proves the withdrawal switches the feature off without discarding any
-- programme, number, revision, goal, limitation, note, receipt or workout.
\set ON_ERROR_STOP on

DO $check$
DECLARE
  numbers bigint;
  revision bigint;
  context_version bigint;
  notes integer;
  attributed integer;
  assigned integer;
  provenance integer;
  receipts integer;
BEGIN
  SELECT count(*), max(revision) INTO numbers, revision FROM public.program_templates
    WHERE id IN ('tpl-legacy','qa-library');
  IF numbers <> 2 OR revision <> 2 THEN RAISE EXCEPTION 'Programs lost by the withdrawal'; END IF;
  IF (SELECT program_number FROM public.program_templates WHERE id='qa-library') IS NULL
  THEN RAISE EXCEPTION 'Program number lost by the withdrawal'; END IF;
  SELECT version INTO context_version FROM private.client_training_context WHERE client_id='client-a';
  IF context_version IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Client goals or limitations lost'; END IF;
  SELECT count(*), count(author_id) INTO notes, attributed FROM public.coach_notes_secure
    WHERE id IN ('qa-note','qa-coach-note');
  IF notes <> 2 OR attributed <> 2 THEN RAISE EXCEPTION 'Notes or their attribution lost'; END IF;
  SELECT count(*), count(*) FILTER (WHERE data#>>'{programSource,revision}'='2')
    INTO assigned, provenance FROM public.workouts WHERE client_id='client-a';
  IF assigned <> 24 OR provenance <> 24 THEN RAISE EXCEPTION 'Assigned workouts or provenance lost'; END IF;
  SELECT count(*) INTO receipts FROM private.trainer_program_assignments;
  IF receipts <> 1 THEN RAISE EXCEPTION 'Assignment receipt lost'; END IF;
  IF to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL
    OR to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') IS NOT NULL
  THEN RAISE EXCEPTION 'Withdrawal left the trainer library reachable'; END IF;
END $check$;

SELECT 'PASS withdrawal keeps programs, numbers, revisions, goals, limitations, notes, receipts and workouts' AS result;
