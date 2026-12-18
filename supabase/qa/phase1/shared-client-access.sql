-- Run only after the independent PostgreSQL release chain is restored.
-- All synthetic changes roll back; the administrator RPC is the actual deployed one.
BEGIN;
SET LOCAL ROLE authenticated;
DO $checks$
DECLARE
  head uuid := '00000000-0000-4000-8000-000000000001';
  contributor uuid := '00000000-0000-4000-8000-000000000002';
  primary_coach uuid := '00000000-0000-4000-8000-000000000003';
  athlete uuid := '00000000-0000-4000-8000-000000000005';
  foreign_coach uuid := 'ba000000-0000-4000-8000-000000000002';
  patched boolean := to_regprocedure('private.pf_can_read_private_coach_note(text)') IS NOT NULL;
  session_id text := 'p0-contributor-plan';
  session_date date;
  version timestamptz;
  doc jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  PERFORM public.pf_write_coach_note('client-b','p0-private',0,'Synthetic private',false,false);
  PERFORM public.pf_write_coach_note('client-b','p0-shared',0,'Synthetic shared',true,false);
  PERFORM set_config('request.jwt.claim.sub',contributor::text,true);
  IF EXISTS (SELECT FROM public.clients WHERE id='client-b') THEN RAISE EXCEPTION 'Unassigned client visible'; END IF;
  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  PERFORM public.pf_set_client_coach_access('client-b',contributor,'contributing',NULL);
  PERFORM set_config('request.jwt.claim.sub',contributor::text,true);
  IF NOT EXISTS (SELECT FROM public.clients WHERE id='client-b')
    OR NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_roster_summaries()) r WHERE r->>'id'='client-b')
    OR NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_client_workouts('client-b')) r WHERE r->>'id'='collab-delivery-workout')
    OR NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-shared')
    THEN RAISE EXCEPTION 'Contributor client, roster, history or shared note missing'; END IF;
  IF (EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-private')) = patched
    THEN RAISE EXCEPTION 'Unexpected predecessor/patched private note visibility'; END IF;
  IF patched THEN
    BEGIN
      PERFORM public.pf_write_coach_note('client-b','p0-private',1,'Forbidden',true,false);
      RAISE EXCEPTION 'Hidden private note overwritten';
    EXCEPTION WHEN serialization_failure THEN NULL; END;
    BEGIN
      PERFORM public.pf_write_coach_note('client-b','p0-private',1,NULL,false,false);
      RAISE EXCEPTION 'Hidden private note deleted';
    EXCEPTION WHEN serialization_failure THEN NULL; END;
    BEGIN
      PERFORM public.pf_write_coach_note('client-b','p0-new-private',0,'Forbidden',false,false);
      RAISE EXCEPTION 'Contributor created an inaccessible private note';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    PERFORM public.pf_write_coach_note('client-b','p0-shared',1,'Shared edit',true,false);
    BEGIN
      PERFORM public.pf_write_coach_note('client-b','p0-shared',2,'Forbidden private',false,false);
      RAISE EXCEPTION 'Contributor made a shared note private';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END IF;
  SELECT max(date)+1 INTO session_date FROM public.workouts WHERE client_id='client-b';
  doc:=jsonb_build_object('id',session_id,'date',session_date,'title','P0 synthetic','status','planned','blocks','[]'::jsonb);
  PERFORM public.save_coach_workout_batch(jsonb_build_array(jsonb_build_object(
    'id',session_id,'client_id','client-b','date',session_date,'data',doc,'expected_version',NULL)));
  SELECT updated_at INTO STRICT version FROM public.workouts WHERE id=session_id AND author_id=contributor AND updated_by=contributor;
  doc:=doc || '{"title":"Updated P0 plan"}'::jsonb;
  PERFORM public.save_coach_workout_batch(jsonb_build_array(jsonb_build_object(
    'id',session_id,'client_id','client-b','date',session_date,'data',doc,'expected_version',version)));
  DELETE FROM public.workouts WHERE id=session_id;
  SELECT updated_at INTO STRICT version FROM public.workouts WHERE id=session_id AND author_id=contributor
    AND updated_by=contributor AND data->>'title'='Updated P0 plan';
  PERFORM public.save_workout_results_secure(session_id,'client-b',version,'{"status":"completed","blocks":[]}'::jsonb);
  IF NOT EXISTS (SELECT FROM public.workouts WHERE id=session_id AND delivered_by=contributor AND author_id=contributor)
    THEN RAISE EXCEPTION 'Server attribution missing'; END IF;
  PERFORM set_config('request.jwt.claim.sub',foreign_coach::text,true);
  IF EXISTS (SELECT FROM public.clients WHERE id='client-b')
    OR EXISTS (SELECT FROM public.coach_notes_secure WHERE client_id='client-b')
    OR public.pf_client_workouts('client-b')<>'[]'::jsonb THEN RAISE EXCEPTION 'Foreign organization access'; END IF;
  PERFORM set_config('request.jwt.claim.sub',athlete::text,true);
  IF EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-private')
    OR NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-shared') THEN RAISE EXCEPTION 'Athlete note scope changed'; END IF;
  PERFORM set_config('request.jwt.claim.sub',primary_coach::text,true);
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-private') THEN RAISE EXCEPTION 'Primary private note missing'; END IF;
  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='p0-private') THEN RAISE EXCEPTION 'Owner private note missing'; END IF;
  PERFORM public.pf_set_client_coach_access('client-b',contributor,NULL,'contributing');
  PERFORM set_config('request.jwt.claim.sub',contributor::text,true);
  IF EXISTS (SELECT FROM public.clients WHERE id='client-b')
    OR EXISTS (SELECT FROM public.coach_notes_secure WHERE client_id='client-b')
    OR EXISTS (SELECT FROM jsonb_array_elements(public.pf_roster_summaries()) r WHERE r->>'id'='client-b')
    OR public.pf_client_workouts('client-b')<>'[]'::jsonb THEN RAISE EXCEPTION 'Revocation did not take effect'; END IF;
END $checks$;
-- Check that private-only invalidations are not sent to contributors while
-- shared->private transitions still invalidate a formerly visible note.
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
SELECT public.pf_set_client_coach_access('client-b','00000000-0000-4000-8000-000000000002','contributing',NULL);
RESET ROLE;
SELECT set_config('pf.test.note_signals_before',(SELECT count(*)::text FROM realtime.messages
  WHERE topic='user:00000000-0000-4000-8000-000000000002' AND payload->>'table'='coach_notes_secure'
    AND payload->>'client_id'='client-b'),true);
SET LOCAL ROLE authenticated;
SELECT public.pf_write_coach_note('client-b','p0-private-signal',0,'Private synthetic signal',false,false);
RESET ROLE;
DO $signal$
DECLARE patched boolean := to_regprocedure('private.pf_can_read_private_coach_note(text)') IS NOT NULL;
BEGIN
  IF (SELECT count(*) FROM realtime.messages
      WHERE topic='user:00000000-0000-4000-8000-000000000002' AND payload->>'table'='coach_notes_secure'
        AND payload->>'client_id'='client-b') <> current_setting('pf.test.note_signals_before')::bigint + (CASE WHEN patched THEN 0 ELSE 1 END)
  THEN RAISE EXCEPTION 'Private note signal reached contributing trainer'; END IF;
END $signal$;
SELECT set_config('pf.test.note_signals_before',(SELECT count(*)::text FROM realtime.messages
  WHERE topic='user:00000000-0000-4000-8000-000000000002' AND payload->>'table'='coach_notes_secure'
    AND payload->>'client_id'='client-b'),true);
SET LOCAL ROLE authenticated;
SELECT public.pf_write_coach_note('client-b','p0-transition',0,'Shared synthetic signal',true,false);
SELECT public.pf_write_coach_note('client-b','p0-transition',1,'Private synthetic transition',false,false);
RESET ROLE;
DO $signal$
BEGIN
  IF (SELECT count(*) FROM realtime.messages
      WHERE topic='user:00000000-0000-4000-8000-000000000002' AND payload->>'table'='coach_notes_secure'
        AND payload->>'client_id'='client-b') <> current_setting('pf.test.note_signals_before')::bigint + 2
  THEN RAISE EXCEPTION 'Shared-note invalidation lost on privacy transition'; END IF;
END $signal$;
ROLLBACK;
