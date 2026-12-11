-- Synthetic users from the populated trainer-library fixture.
BEGIN;
INSERT INTO private.coach_allowlist VALUES ('other-trainer@example.test');
SET LOCAL ROLE authenticated;
DO $checks$
DECLARE
  head uuid := '00000000-0000-4000-8000-000000000001';
  assigned uuid := '00000000-0000-4000-8000-000000000002';
  primary_coach uuid := '00000000-0000-4000-8000-000000000003';
  athlete uuid := '00000000-0000-4000-8000-000000000005';
  foreign_coach uuid := 'ba000000-0000-0000-0000-000000000002';
  context jsonb := '{"goals":[{"label":"Balance","patterns":["single-leg"],"term":"short"},{"label":"Return to training","patterns":[],"term":"long"}],"limitations":[{"kind":"exercise","value":"Jumping"}]}';
BEGIN
  PERFORM set_config('request.jwt.claim.sub',assigned::text,true);
  IF EXISTS (SELECT FROM public.clients WHERE id='client-b') THEN RAISE EXCEPTION 'Unassigned profile visible'; END IF;
  BEGIN
    PERFORM public.pf_set_client_coach_access('client-b',assigned,'contributing',NULL);
    RAISE EXCEPTION 'Coach granted their own access';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_client_coach_access('client-b')) AS coach
    WHERE coach->>'id'=primary_coach::text AND coach->>'role'='primary') THEN RAISE EXCEPTION 'Primary missing'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_client_coach_access('client-b')) AS coach
    WHERE coach->>'id'=foreign_coach::text) THEN RAISE EXCEPTION 'Foreign coach disclosed'; END IF;
  BEGIN
    PERFORM public.pf_set_client_coach_access('client-b',foreign_coach,'contributing',NULL);
    RAISE EXCEPTION 'Foreign assignment allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM public.pf_set_client_coach_access('client-b',primary_coach,NULL,'primary');
    RAISE EXCEPTION 'Primary revoked';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  PERFORM public.pf_set_client_coach_access('client-b',assigned,'contributing',NULL);
  PERFORM public.pf_set_client_coach_access('client-b',assigned,'contributing',NULL);
  BEGIN
    PERFORM public.pf_set_client_coach_access('client-b',assigned,'delivering',NULL);
    RAISE EXCEPTION 'Stale grant accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub',assigned::text,true);
  IF (SELECT count(*) FROM public.clients WHERE id='client-b')<>1
    OR (SELECT count(*) FROM public.workouts WHERE client_id='client-b' AND id='wo-b-1')<>1 THEN RAISE EXCEPTION 'Shared profile or workout missing'; END IF;
  IF public.pf_get_training_context('client-b') IS DISTINCT FROM '{"data":null,"version":0,"canEdit":true}'::jsonb
    THEN RAISE EXCEPTION 'Empty profile is not editable'; END IF;
  IF public.pf_save_training_context('client-b',0,context)<>1 THEN RAISE EXCEPTION 'Context was not created'; END IF;
  IF public.pf_get_training_context('client-b')->'data' IS DISTINCT FROM context THEN RAISE EXCEPTION 'Context did not persist'; END IF;
  PERFORM public.pf_write_coach_note('client-b','collab-note',0,'Private synthetic note',false,false);
  PERFORM public.pf_write_coach_note('client-b','collab-note',0,'Private synthetic note',false,false);
  BEGIN
    INSERT INTO public.coach_notes_secure(id,client_id,date,text) VALUES ('direct-write','client-b',current_date,'Bypass attempt');
    RAISE EXCEPTION 'Direct note write bypassed the versioned RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='collab-note' AND revision=1
      AND author_id=assigned AND author_label='Trainer A' AND authored_at IS NOT NULL)
    THEN RAISE EXCEPTION 'Note attribution or retry failed'; END IF;

  PERFORM set_config('request.jwt.claim.sub',primary_coach::text,true);
  PERFORM public.pf_write_coach_note('client-b','collab-note',1,'Private synthetic note',true,false);
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='collab-note' AND author_id=assigned AND revision=2)
    THEN RAISE EXCEPTION 'Edit altered author or revision'; END IF;
  BEGIN
    PERFORM public.pf_write_coach_note('client-b','collab-note',1,NULL,false,false);
    RAISE EXCEPTION 'Stale delete accepted';
  EXCEPTION WHEN serialization_failure THEN NULL; END;
  PERFORM set_config('request.jwt.claim.sub',athlete::text,true);
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='collab-note')
    OR (public.pf_get_training_context('client-b')->>'canEdit') <> 'false'
    THEN RAISE EXCEPTION 'Own shared note or context invisible'; END IF;
  BEGIN
    PERFORM public.pf_write_coach_note('client-b','collab-note',2,NULL,false,false);
    RAISE EXCEPTION 'Client deleted coach note';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  PERFORM public.pf_set_client_coach_access('client-b',assigned,'delivering','contributing');
  PERFORM public.pf_write_coach_note('client-b','collab-note',2,'Private synthetic note',false,false);
  PERFORM set_config('request.jwt.claim.sub',assigned::text,true);
  IF (public.pf_get_training_context('client-b')->>'canEdit') <> 'false'
    OR NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='collab-note')
    THEN RAISE EXCEPTION 'Session coach read permissions incorrect'; END IF;
  BEGIN
    PERFORM public.pf_save_training_context('client-b',1,context);
    RAISE EXCEPTION 'Session coach edited goals';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub',head::text,true);
  PERFORM public.pf_set_client_coach_access('client-b',assigned,NULL,'delivering');
  PERFORM public.pf_write_coach_note('client-b','after-revoke',0,'Scoped to active coaches',false,false);
  PERFORM set_config('request.jwt.claim.sub',assigned::text,true);
  IF EXISTS (SELECT FROM public.clients WHERE id='client-b') OR
     EXISTS (SELECT FROM public.workouts WHERE client_id='client-b') OR
     EXISTS (SELECT FROM public.coach_notes_secure WHERE client_id='client-b')
     THEN RAISE EXCEPTION 'Revoked coach still has data access'; END IF;
  BEGIN
    PERFORM public.pf_get_training_context('client-b');
    RAISE EXCEPTION 'Revoked coach still has context access';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $checks$;
RESET ROLE;
DO $signals$
BEGIN
  IF (SELECT count(*) FROM realtime.messages WHERE topic='user:00000000-0000-4000-8000-000000000002'
    AND payload->>'client_id'='client-b' AND payload->>'table'='coach_client_assignments')<>3
   OR (SELECT count(*) FROM realtime.messages WHERE topic='user:00000000-0000-4000-8000-000000000005'
    AND payload->>'client_id'='client-b' AND payload->>'table'='coach_notes_secure')<>2
   OR (SELECT count(*) FROM realtime.messages WHERE topic='user:00000000-0000-4000-8000-000000000002'
    AND payload->>'client_id'='client-b' AND payload->>'table'='coach_notes_secure')<>3
   THEN RAISE EXCEPTION 'Grant, revoke or private visibility signal was misrouted'; END IF;
  IF EXISTS (SELECT FROM realtime.messages WHERE payload->>'client_id'='client-b'
     AND payload->>'table' IN ('coach_notes_secure','coach_client_assignments','client_training_context')
     AND (payload - ARRAY['table','operation','client_id'])<>'{}') THEN RAISE EXCEPTION 'Realtime payload includes row data'; END IF;
END $signals$;
COMMIT;
