-- Runs after supabase/proposals/coach_program_library_withdraw.sql.
-- Proves the withdrawal switches the feature off without discarding any
-- programme, number, revision, goal, limitation, note, receipt or workout.
\set ON_ERROR_STOP on

DO $check$
DECLARE
  programs integer;
  max_rev bigint;
  context_version bigint;
  note_count integer;
  attributed integer;
  assigned integer;
  provenance integer;
  receipts integer;
BEGIN
  SELECT count(*), max(t.revision) INTO programs, max_rev FROM public.program_templates t
    WHERE t.id IN ('tpl-legacy','qa-library');
  IF programs <> 2 OR max_rev <> 2 THEN RAISE EXCEPTION 'Programs lost by the withdrawal'; END IF;
  IF (SELECT t.program_number FROM public.program_templates t WHERE t.id='qa-library') IS NULL
  THEN RAISE EXCEPTION 'Program number lost by the withdrawal'; END IF;
  SELECT c.version INTO context_version FROM private.client_training_context c WHERE c.client_id='client-a';
  IF context_version IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'Client goals or limitations lost'; END IF;
  SELECT count(*), count(n.author_id) INTO note_count, attributed FROM public.coach_notes_secure n
    WHERE n.id IN ('qa-note','qa-coach-note');
  IF note_count <> 2 OR attributed <> 2 THEN RAISE EXCEPTION 'Notes or their attribution lost'; END IF;
  SELECT count(*), count(*) FILTER (WHERE w.data#>>'{programSource,revision}'='2')
    INTO assigned, provenance FROM public.workouts w WHERE w.client_id='client-a';
  IF assigned <> 24 OR provenance <> 24 THEN RAISE EXCEPTION 'Assigned workouts or provenance lost'; END IF;
  SELECT count(*) INTO receipts FROM private.trainer_program_assignments a;
  IF receipts <> 1 THEN RAISE EXCEPTION 'Assignment receipt lost'; END IF;
  IF to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL
    OR to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') IS NOT NULL
  THEN RAISE EXCEPTION 'Withdrawal left the trainer library reachable'; END IF;
END $check$;

SELECT 'PASS withdrawal keeps programs, numbers, revisions, goals, limitations, notes, receipts and workouts' AS result;
