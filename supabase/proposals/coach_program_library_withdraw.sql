-- WITHDRAWAL for supabase/proposals/coach_program_library.sql.
-- Withdraw the frontend first, then run this on the approved target.
--
-- This is deliberately NOT a data rollback. It removes only the six RPCs that
-- switch the feature on. Every programme, programme number, revision, goal,
-- limitation, note, attribution, assignment receipt and scheduled workout is
-- kept, so re-applying the proposal restores the feature exactly where it was.
-- Columns, private tables and the two write triggers stay in place: they are
-- additive, the previous client ignores them, and removing them would discard
-- data that trainers created after the release.
BEGIN;

DROP FUNCTION IF EXISTS public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint);
DROP FUNCTION IF EXISTS public.pf_add_client_training_note(text,text,text);
DROP FUNCTION IF EXISTS public.pf_save_training_context(text,bigint,jsonb);
DROP FUNCTION IF EXISTS public.pf_get_training_context(text);
DROP FUNCTION IF EXISTS public.pf_save_trainer_program(text,bigint,jsonb);
DROP FUNCTION IF EXISTS public.pf_list_trainer_programs();

DO $check$
DECLARE
  had_editor boolean := to_regprocedure('public.pf_update_program_template(text,jsonb,jsonb)') IS NOT NULL;
BEGIN
  -- Preserved on purpose.
  IF to_regclass('private.client_training_context') IS NULL
    OR to_regclass('private.trainer_program_assignments') IS NULL
    OR to_regclass('public.program_templates') IS NULL
    OR to_regclass('public.coach_notes_secure') IS NULL
  THEN RAISE EXCEPTION 'Withdrawal removed a preserved relation'; END IF;
  IF to_regprocedure('public.save_coach_workout_batch(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Withdrawal removed the coach batch endpoint';
  END IF;
  -- The prior template editor is a deployment fact, not an object this release
  -- owns: require only that the withdrawal did not remove it where it existed.
  IF had_editor AND to_regprocedure('public.pf_update_program_template(text,jsonb,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Withdrawal removed the deployed template editor';
  END IF;
  IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='program_templates' AND column_name='program_number')
    OR NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='program_templates' AND column_name='revision')
    OR NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='coach_notes_secure' AND column_name='author_id')
  THEN RAISE EXCEPTION 'Withdrawal removed a preserved column'; END IF;
  -- Switched off.
  IF to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL
    OR to_regprocedure('public.pf_save_trainer_program(text,bigint,jsonb)') IS NOT NULL
    OR to_regprocedure('public.pf_get_training_context(text)') IS NOT NULL
    OR to_regprocedure('public.pf_save_training_context(text,bigint,jsonb)') IS NOT NULL
    OR to_regprocedure('public.pf_add_client_training_note(text,text,text)') IS NOT NULL
    OR to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') IS NOT NULL
  THEN RAISE EXCEPTION 'Withdrawal left a trainer library RPC reachable'; END IF;
END $check$;

COMMIT;
