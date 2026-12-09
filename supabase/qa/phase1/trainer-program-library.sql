-- Disposable populated Phase 1 fixture only.
INSERT INTO public.organizations(id,name) VALUES('ba000000-0000-0000-0000-000000000001','Independent organization');
INSERT INTO auth.users(id,email,email_confirmed_at) VALUES('ba000000-0000-0000-0000-000000000002','other-trainer@example.test',now());
INSERT INTO public.profiles(id,role,display_name) VALUES('ba000000-0000-0000-0000-000000000002','coach','Other trainer');
INSERT INTO public.org_members(user_id,organization_id,org_role)
VALUES('ba000000-0000-0000-0000-000000000002','ba000000-0000-0000-0000-000000000001','owner');

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',false);
DO $$
DECLARE
  routine jsonb;
  rev bigint;
  number bigint;
  month_routine jsonb;
  visible jsonb;
  dates date[];
  key uuid := 'ba000000-0000-0000-0000-000000000010';
  accord jsonb;
BEGIN
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE p#>>'{data,id}'='tpl-a' AND p#>>'{data,name}'='Synthetic template') THEN
    RAISE EXCEPTION 'Legacy program missing';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
      WHERE NOT ((p ? 'data') AND (p ? 'number') AND (p ? 'revision') AND (p ? 'ownerId') AND (p ? 'designer') AND (p ? 'editable'))
        OR p#>>'{data,id}' IS NULL) THEN
    RAISE EXCEPTION 'List row contract mismatch';
  END IF;
  SELECT jsonb_build_object('id','qa-library','name','QA eight-week program','scope','program',
    'createdAt','2026-12-09T00:00:00Z','library',jsonb_build_object('status','draft','category','Volleyball',
      'goal','Jump training','duration',jsonb_build_object('value',8,'unit','weeks'),'sessionsPerWeek',3),
    'days',jsonb_agg(jsonb_build_object('offset',n/3*7+(n%3)*2,'workout',jsonb_build_object('id','template-'||n,
      'date','2027-01-01','title','Workout '||(n+1),'focus','Jump','status','planned','coachNotes','Land softly',
        'blocks',jsonb_build_array(jsonb_build_object('id','block-'||n,'exerciseId','squat','name','Squat',
          'sets',3,'reps','8','loadKg',0,'restSec',60,'notes','Progress gradually','loggedSets','[]'::jsonb)))) ORDER BY n))
    INTO routine FROM generate_series(0,23) n;
  rev:=public.pf_save_trainer_program('qa-library',NULL,routine);
  SELECT program_number INTO number FROM public.program_templates WHERE id='qa-library';
  IF rev<>1 OR number IS NULL THEN RAISE EXCEPTION 'Server identity missing'; END IF;

  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-library')
    THEN RAISE EXCEPTION 'Draft leaked to other trainer'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',rev,routine);
    RAISE EXCEPTION 'Non-owner updated program';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  routine:=jsonb_set(routine,'{library,status}','"ready"');
  IF public.pf_save_trainer_program('qa-library',rev,routine)<>2 THEN RAISE EXCEPTION 'Revision missing'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-library',rev,routine);
    RAISE EXCEPTION 'Stale update accepted';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub','ba000000-0000-0000-0000-000000000002',true);
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-library')
    THEN RAISE EXCEPTION 'Ready program leaked between organizations'; END IF;
  BEGIN
    PERFORM public.pf_get_training_context('client-a');
    RAISE EXCEPTION 'Training context leaked between organizations';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;

  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
  SELECT p INTO visible FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-library';
  IF visible IS NULL OR (visible->>'editable') IS DISTINCT FROM 'false' OR (visible->>'designer') IS DISTINCT FROM 'Trainer A'
     OR (visible->>'number')::bigint IS DISTINCT FROM number THEN RAISE EXCEPTION 'Staff program attribution mismatch'; END IF;
  -- January 31, 2028 is Monday. Four fixed weeks end before February 28.
  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  month_routine := routine || jsonb_build_object('id','qa-month','days',
    jsonb_build_array((routine->'days'->0) || jsonb_build_object('offset',28)));
  month_routine := jsonb_set(month_routine,'{library,duration}','{"value":1,"unit":"months"}');
  PERFORM public.pf_save_trainer_program('qa-month',NULL,month_routine);
  BEGIN
    PERFORM public.pf_assign_trainer_program('ba000000-0000-0000-0000-000000000013','qa-month',1,'client-a',
      '2028-01-31',ARRAY[0],4,'weeks',ARRAY[DATE '2028-02-28'],'{}');
    RAISE EXCEPTION 'A fixed four-week assignment accepted the exclusive endpoint';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL; END;
  accord:=public.pf_assign_trainer_program('ba000000-0000-0000-0000-000000000013','qa-month',1,'client-a',
    '2028-01-31',ARRAY[0],1,'months',ARRAY[DATE '2028-02-28'],'{}');
  IF (accord->>'assigned')::int<>1 THEN RAISE EXCEPTION 'Calendar month assignment failed'; END IF;
  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',true);
  -- 2027-01-04 is Monday. Fixed eight weeks, three days per week.
  SELECT array_agg(DATE '2027-01-04'+n/3*7+(n%3)*2 ORDER BY n) INTO dates FROM generate_series(0,23) n;
  accord:=public.pf_assign_trainer_program(key,'qa-library',2,'client-b','2027-01-04',ARRAY[0,2,4],
    8,'weeks',dates,'{}');
  IF (accord->>'assigned')::int<>24 OR accord->>'assignedBy'<>'00000000-0000-4000-8000-000000000003'
    OR accord->>'createdBy'<>'00000000-0000-4000-8000-000000000002'
    OR public.pf_assign_trainer_program(key,'qa-library',2,'client-b','2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}')<>accord THEN
    RAISE EXCEPTION 'Assignment receipt or retry mismatch';
  END IF;
  BEGIN
    PERFORM public.pf_assign_trainer_program('ba000000-0000-0000-0000-000000000011','qa-library',2,'client-b',
      '2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}');
    RAISE EXCEPTION 'Conflicts ignored';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  IF (SELECT array_agg(date ORDER BY date) FROM public.workouts WHERE client_id='client-b' AND date>=DATE '2027-01-04')
      IS DISTINCT FROM dates THEN RAISE EXCEPTION 'Workout calendar differs from preview'; END IF;
  IF (SELECT count(*) FROM public.workouts WHERE client_id='client-b' AND date=ANY(dates)
    AND data#>>'{programSource,revision}'='2' AND data#>>'{programSource,assignmentId}'=key::text)<>24 THEN
    RAISE EXCEPTION 'Canonical provenance missing from assigned workouts'; END IF;
  UPDATE public.workouts SET data=jsonb_set(data,'{title}','"Client edit"') WHERE client_id='client-b' AND date=dates[1];
  IF (SELECT data#>>'{programSource,revision}' FROM public.workouts WHERE client_id='client-b' AND date=dates[1])
    IS DISTINCT FROM '2' THEN RAISE EXCEPTION 'Editing an assigned workout lost its provenance'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements((SELECT p#>'{data,days}' FROM jsonb_array_elements(public.pf_list_trainer_programs()) p
    WHERE p#>>'{data,id}'='qa-library')) d WHERE d#>>'{workout,title}'='Client edit') THEN
    RAISE EXCEPTION 'Assigned workout modified its source';
  END IF;
  BEGIN
    PERFORM public.pf_assign_trainer_program('ba000000-0000-0000-0000-000000000012','qa-library',2,'client-a',
      '2027-01-04',ARRAY[0,2,4],8,'weeks',dates,'{}');
    RAISE EXCEPTION 'Unauthorized assignment';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
END $$;

SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000004',false);
SELECT public.pf_add_client_training_note('client-a','qa-note','Note from own account');
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.coach_notes_secure WHERE id='note-a') THEN RAISE EXCEPTION 'Private note leaked'; END IF;
  BEGIN
    PERFORM public.pf_add_client_training_note('client-b','qa-note-other','Should be refused');
    RAISE EXCEPTION 'Could add a note for another client';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
END $$;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',false);
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id='qa-note' AND shared AND authored_at IS NOT NULL
    AND author_id='00000000-0000-4000-8000-000000000004') THEN
    RAISE EXCEPTION 'Coach cannot see attributed client note';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM private.program_versions WHERE program_id='qa-library' AND version=1
    AND data#>>'{library,status}'='draft') THEN RAISE EXCEPTION 'Previous revision not preserved'; END IF;
END $$;
