-- Read-only-to-the-product acceptance for supabase/proposals/coach_program_library.sql.
-- Runs on the disposable Supabase coach stack after phase1_coach_acceptance.sql and
-- after the proposal has been applied (twice, to prove it is safe to re-apply).
-- Synthetic identities and records only. No production connection.
\set ON_ERROR_STOP on

-- Coaches: verified accounts on the allowlist, as the invitation path creates them.
INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data) VALUES
  ('ca000000-0000-4000-8000-000000000001','phase1-coach-a@example.test',now(),'{"display_name":"Coach A"}'),
  ('ca000000-0000-4000-8000-000000000002','phase1-coach-b@example.test',now(),'{"display_name":"Coach B"}');
INSERT INTO private.coach_allowlist(email) VALUES ('phase1-coach-a@example.test'),('phase1-coach-b@example.test');
INSERT INTO public.profiles(id,role) VALUES
  ('ca000000-0000-4000-8000-000000000001','coach'),('ca000000-0000-4000-8000-000000000002','coach');

-- Clients are created by their own coach: the deployed trigger sets ownership
-- and requires a verified coach, exactly as in the application.
SET ROLE authenticated;
DO $setup$
BEGIN
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);
  INSERT INTO public.clients(id,email,data) VALUES
    ('client-a','phase1-athlete-a@example.test','{"name":"Athlete A"}');
  INSERT INTO public.program_templates(id,owner_id,data) VALUES ('tpl-legacy','ca000000-0000-4000-8000-000000000001',
    '{"id":"tpl-legacy","name":"Legacy template","scope":"program","createdAt":"2026-01-01T00:00:00Z",
      "days":[{"offset":0,"workout":{"id":"legacy-1","date":"2026-01-01","title":"Legacy session","status":"planned","blocks":[]}}]}');
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000002',true);
  INSERT INTO public.clients(id,email,data) VALUES
    ('client-b','phase1-athlete-b@example.test','{"name":"Athlete B"}');
END $setup$;
RESET ROLE;

-- The athletes accept their invitations afterwards; the deployed signup link
-- creates their profiles and client ids.
INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data) VALUES
  ('ca000000-0000-4000-8000-000000000003','phase1-athlete-a@example.test',now(),'{"display_name":"Athlete A"}'),
  ('ca000000-0000-4000-8000-000000000004','phase1-athlete-b@example.test',now(),'{}');

SET ROLE authenticated;
DO $qa$
DECLARE
  routine jsonb;
  rev bigint;
  number bigint;
  visible jsonb;
  dates date[];
  receipt jsonb;
  other jsonb;
  key uuid := 'ca000000-0000-4000-8000-0000000000aa';
BEGIN
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);

  -- 1. The pre-existing template keeps its identity and gains server-owned fields.
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='tpl-legacy' AND p#>>'{data,name}'='Legacy template')
  THEN RAISE EXCEPTION 'Legacy template missing from the library'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE NOT ((p ? 'data') AND (p ? 'number') AND (p ? 'revision') AND (p ? 'ownerId') AND (p ? 'designer') AND (p ? 'editable'))
        OR p#>>'{data,id}' IS NULL OR (p->>'number')::bigint IS NULL)
  THEN RAISE EXCEPTION 'Library row contract mismatch'; END IF;
  IF (SELECT p->>'designer' FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='tpl-legacy') IS DISTINCT FROM 'Coach A'
  THEN RAISE EXCEPTION 'Designer attribution missing'; END IF;
  IF (SELECT (p->>'revision')::bigint FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='tpl-legacy') IS DISTINCT FROM 1
  THEN RAISE EXCEPTION 'Existing template must start at revision 1'; END IF;

  -- 2. A new program gets an immutable number and revision 1.
  SELECT jsonb_build_object('id','qa-library','name','QA eight-week program','scope','program',
    'createdAt','2026-12-10T00:00:00Z','library',jsonb_build_object('status','draft','category','Volleyball',
      'goal','Jump training','duration',jsonb_build_object('value',8,'unit','weeks'),'sessionsPerWeek',3),
    'days',jsonb_agg(jsonb_build_object('offset',n/3*7+(n%3)*2,'workout',jsonb_build_object('id','template-'||n,
      'date','2027-01-01','title','Workout '||(n+1),'focus','Jump','status','planned','coachNotes','Land softly',
        'blocks',jsonb_build_array(jsonb_build_object('id','block-'||n,'exerciseId','squat','name','Squat',
          'sets',3,'reps','8','loadKg',0,'restSec',60,'notes','Progress gradually','loggedSets','[]'::jsonb)))) ORDER BY n))
    INTO routine FROM generate_series(0,23) n;
  rev := public.pf_save_trainer_program('qa-library',NULL,routine);
  SELECT program_number INTO number FROM public.program_templates WHERE id='qa-library';
  IF rev <> 1 OR number IS NULL THEN RAISE EXCEPTION 'Server identity missing on insert'; END IF;
  IF (SELECT revision FROM public.program_templates WHERE id='qa-library') <> 1
  THEN RAISE EXCEPTION 'Inserted program must report revision 1'; END IF;

  -- 3. Payload validation and stale writes.
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',rev,routine || '{"library":{"status":"publish"}}');
    RAISE EXCEPTION 'Invalid status accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
  routine := jsonb_set(routine,'{library,status}','"ready"');
  IF public.pf_save_trainer_program('qa-library',rev,routine) <> 2 THEN RAISE EXCEPTION 'Revision did not advance'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',1,routine);
    RAISE EXCEPTION 'Stale revision accepted';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',2,routine || '{"id":"other-id"}');
    RAISE EXCEPTION 'Program id mismatch accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;

  -- 4. Draft privacy, ready sharing and the client boundary.
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000002',true);
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-library')
  THEN RAISE EXCEPTION 'Ready program not shared with another verified coach'; END IF;
  IF (SELECT p->>'editable' FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='qa-library') IS DISTINCT FROM 'false'
  THEN RAISE EXCEPTION 'Another coach can edit a shared program'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',2,routine);
    RAISE EXCEPTION 'Non-owner saved another coach program';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000003',true);
  IF public.pf_list_trainer_programs() <> '[]'::jsonb THEN RAISE EXCEPTION 'Client read the coach library'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-client',NULL,routine);
    RAISE EXCEPTION 'Client saved a program';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;

  -- 5. Client planning context.
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);
  IF public.pf_save_training_context('client-a',0,'{"goals":[{"label":"Jump higher","patterns":["jump"]}],
      "limitations":[{"kind":"exercise","value":"squat"}]}') <> 1 THEN RAISE EXCEPTION 'Context not created'; END IF;
  BEGIN
    PERFORM public.pf_save_training_context('client-a',0,'{"goals":[],"limitations":[]}');
    RAISE EXCEPTION 'Stale context version accepted';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  BEGIN
    PERFORM public.pf_save_training_context('client-b',0,'{"goals":[],"limitations":[]}');
    RAISE EXCEPTION 'Context written for another coach client';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
  IF (public.pf_get_training_context('client-a')->>'version')::bigint <> 1
  THEN RAISE EXCEPTION 'Context version not returned'; END IF;
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000003',true);
  IF public.pf_get_training_context('client-a')->'data'->>'goals' IS NULL
  THEN RAISE EXCEPTION 'Client cannot read own planning context'; END IF;
  BEGIN
    PERFORM public.pf_get_training_context('client-b');
    RAISE EXCEPTION 'Client read another client context';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;

  -- 6. Assignment: exact preview, retry receipt, provenance, authorization.
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);
  SELECT array_agg(DATE '2027-01-04'+n/3*7+(n%3)*2 ORDER BY n) INTO dates FROM generate_series(0,23) n;
  BEGIN
    PERFORM public.pf_assign_trainer_program(key,'qa-library',2,'client-a','2027-01-04',ARRAY[0,2,4],8,'weeks',dates[1:23],'{}');
    RAISE EXCEPTION 'Short preview accepted';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  BEGIN
    PERFORM public.pf_assign_trainer_program(key,'qa-library',1,'client-a','2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}');
    RAISE EXCEPTION 'Stale program revision accepted';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  BEGIN
    PERFORM public.pf_assign_trainer_program(key,'qa-library',2,'client-a','2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}',0);
    RAISE EXCEPTION 'Stale context version accepted at assignment';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  receipt := public.pf_assign_trainer_program(key,'qa-library',2,'client-a','2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}',1);
  IF (receipt->>'assigned')::int <> 24 OR receipt->>'assignedBy'<>'ca000000-0000-4000-8000-000000000001'
    OR receipt->>'createdBy'<>'ca000000-0000-4000-8000-000000000001'
    OR public.pf_assign_trainer_program(key,'qa-library',2,'client-a','2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}',1) <> receipt
  THEN RAISE EXCEPTION 'Assignment receipt or retry mismatch'; END IF;
  IF (SELECT array_agg(date ORDER BY date) FROM public.workouts WHERE client_id='client-a') IS DISTINCT FROM dates
  THEN RAISE EXCEPTION 'Workout calendar differs from the preview'; END IF;
  IF (SELECT count(*) FROM public.workouts WHERE client_id='client-a'
      AND data#>>'{programSource,revision}'='2' AND data#>>'{programSource,assignmentId}'=key::text) <> 24
  THEN RAISE EXCEPTION 'Canonical provenance missing from assigned workouts'; END IF;
  UPDATE public.workouts SET data=jsonb_set(data,'{title}','"Client edit"') WHERE client_id='client-a' AND date=dates[1];
  IF (SELECT data#>>'{programSource,revision}' FROM public.workouts WHERE client_id='client-a' AND date=dates[1])
     IS DISTINCT FROM '2' THEN RAISE EXCEPTION 'Editing an assigned workout lost its provenance'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements((SELECT p#>'{data,days}' FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='qa-library')) d WHERE d#>>'{workout,title}'='Client edit')
  THEN RAISE EXCEPTION 'Assigned workout modified its source program'; END IF;
  BEGIN
    PERFORM public.pf_assign_trainer_program('ca000000-0000-4000-8000-0000000000bb','qa-library',2,'client-b',
      '2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}',1);
    RAISE EXCEPTION 'Assignment to another coach client accepted';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;

  -- 7. Notes: attribution is server-owned for both directions.
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000003',true);
  PERFORM public.pf_add_client_training_note('client-a','qa-note','Note from the athlete');
  BEGIN
    PERFORM public.pf_add_client_training_note('client-b','qa-note-other','Should be refused');
    RAISE EXCEPTION 'Client added a note for another client';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
  PERFORM set_config('request.jwt.claim.sub','ca000000-0000-4000-8000-000000000001',true);
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='qa-note' AND shared AND authored_at IS NOT NULL
      AND author_id='ca000000-0000-4000-8000-000000000003' AND author_label='Athlete A')
  THEN RAISE EXCEPTION 'Coach cannot see the attributed client note'; END IF;
  -- A browser-supplied author is ignored: the trigger replaces it with the caller.
  INSERT INTO public.coach_notes_secure(id,client_id,date,text,shared,author_id,author_label)
    VALUES('qa-coach-note','client-a',DATE '2026-12-10','Coach note',true,'ca000000-0000-4000-8000-000000000002','Forged');
  IF (SELECT author_id FROM public.coach_notes_secure WHERE id='qa-coach-note')
     IS DISTINCT FROM 'ca000000-0000-4000-8000-000000000001'
  THEN RAISE EXCEPTION 'Browser-supplied note author was accepted'; END IF;
  IF (SELECT author_label FROM public.coach_notes_secure WHERE id='qa-coach-note') IS DISTINCT FROM 'Coach A'
  THEN RAISE EXCEPTION 'Note attribution label is wrong'; END IF;
  IF EXISTS (SELECT FROM public.coach_notes_secure WHERE id='qa-note' AND author_label='phase1-athlete-a@example.test')
  THEN RAISE EXCEPTION 'Attribution leaked an email address'; END IF;
END $qa$;
RESET ROLE;
SELECT 'PASS coach program library: identity, contract, privacy, context, assignment and attribution' AS result;
