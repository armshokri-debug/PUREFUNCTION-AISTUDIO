-- DISPOSABLE TEST ONLY. Never uninstall this schema from an activated installation.
-- Withdraw the feature using a previously verified compatible frontend while
-- retaining its database objects and records; fix forward after new writes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
LOCK TABLE public.program_templates, public.workouts, public.coach_notes_secure,
  private.program_versions, private.client_training_context, private.trainer_program_assignments
  IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF current_setting('pf.trainer_library_disposable_rollback', true) IS DISTINCT FROM 'yes'
  THEN RAISE EXCEPTION 'Destructive uninstall is restricted to disposable fixtures' USING ERRCODE='55000'; END IF;
  IF EXISTS (SELECT FROM private.client_training_context)
    OR EXISTS (SELECT FROM private.trainer_program_assignments)
    OR EXISTS (SELECT FROM public.program_templates WHERE data ? 'library')
    OR EXISTS (SELECT FROM private.program_versions WHERE data ? 'library')
    OR EXISTS (SELECT FROM public.workouts WHERE data ? 'programSource')
    OR EXISTS (SELECT FROM public.coach_notes_secure WHERE author_id IS NOT NULL OR authored_at IS NOT NULL OR author_label IS NOT NULL)
  THEN RAISE EXCEPTION 'Trainer library contains state; retain schema and fix forward' USING ERRCODE='55000'; END IF;
END $guard$;

DROP TRIGGER IF EXISTS workout_program_source ON public.workouts;
DROP TRIGGER IF EXISTS trainer_note_author ON public.coach_notes_secure;
DROP TRIGGER IF EXISTS program_identity ON public.program_templates;

DROP FUNCTION IF EXISTS public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint);
DROP FUNCTION IF EXISTS public.pf_add_client_training_note(text,text,text);
DROP FUNCTION IF EXISTS public.pf_save_training_context(text,bigint,jsonb);
DROP FUNCTION IF EXISTS public.pf_get_training_context(text);
DROP FUNCTION IF EXISTS public.pf_save_trainer_program(text,bigint,jsonb);
DROP FUNCTION IF EXISTS public.pf_list_trainer_programs();

DROP TABLE IF EXISTS private.trainer_program_assignments;
DROP TABLE IF EXISTS private.client_training_context;

DROP FUNCTION IF EXISTS private.pf_workout_program_source();
DROP FUNCTION IF EXISTS private.pf_note_attribution();
DROP FUNCTION IF EXISTS private.pf_program_visible(uuid,jsonb);
DROP FUNCTION IF EXISTS private.pf_preserve_program_identity();

ALTER TABLE public.coach_notes_secure DROP COLUMN IF EXISTS author_id, DROP COLUMN IF EXISTS authored_at,
  DROP COLUMN IF EXISTS author_label;
ALTER TABLE public.program_templates DROP CONSTRAINT IF EXISTS program_number_unique;
ALTER TABLE public.program_templates DROP COLUMN IF EXISTS program_number;

DO $check$
BEGIN
  IF to_regclass('public.program_templates') IS NULL OR to_regclass('public.coach_notes_secure') IS NULL
    OR to_regclass('private.program_versions') IS NULL
  THEN RAISE EXCEPTION 'Rollback removed a pre-existing relation'; END IF;
  IF to_regprocedure('public.save_coach_workout_batch(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'Rollback removed the coach batch endpoint';
  END IF;
  IF to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL
    OR to_regprocedure('public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint)') IS NOT NULL
    OR to_regclass('private.client_training_context') IS NOT NULL
    OR to_regclass('private.trainer_program_assignments') IS NOT NULL
  THEN RAISE EXCEPTION 'Rollback left a trainer library object in place'; END IF;
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
    AND table_name='program_templates' AND column_name='program_number') THEN
    RAISE EXCEPTION 'Rollback left the program number column in place';
  END IF;
END $check$;

COMMIT;
