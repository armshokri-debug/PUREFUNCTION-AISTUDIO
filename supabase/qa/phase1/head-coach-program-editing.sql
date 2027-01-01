-- Synthetic disposable fixture only. Requires head_coach_program_editing.sql.
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
DO $test$
DECLARE program jsonb; edited jsonb; row_data jsonb; actor uuid;
BEGIN
  SELECT data || jsonb_build_object('id','qa-head-edit','name','Trainer original') INTO program FROM public.program_templates WHERE id='qa-library';
  IF public.pf_save_trainer_program('qa-head-edit',NULL,program) IS DISTINCT FROM 1::bigint THEN RAISE EXCEPTION 'Trainer program not saved'; END IF;
  edited:=program || jsonb_build_object('name','Head coach edit');
  -- Another trainer, a client and another organization's owner stay refused.
  FOREACH actor IN ARRAY ARRAY['00000000-0000-4000-8000-000000000003'::uuid,'00000000-0000-4000-8000-000000000005'::uuid,'ba000000-0000-0000-0000-000000000002'::uuid] LOOP
    PERFORM set_config('request.jwt.claim.sub',actor::text,true);
    BEGIN
      PERFORM public.pf_save_trainer_program('qa-head-edit',1,edited);
      RAISE EXCEPTION 'Unauthorized program edit allowed for %',actor;
    EXCEPTION WHEN SQLSTATE '40001' OR SQLSTATE '42501' THEN NULL; END;
    IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-edit' AND p->>'editable'='true')
    THEN RAISE EXCEPTION 'Program offered as editable to %',actor; END IF;
  END LOOP;
  -- The head coach can edit it.
  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  SELECT p INTO row_data FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-edit';
  IF row_data->>'editable' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Head coach cannot edit trainer program'; END IF;
  IF public.pf_save_trainer_program('qa-head-edit',1,edited) IS DISTINCT FROM 2::bigint THEN RAISE EXCEPTION 'Head coach edit not saved'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-head-edit',1,edited);
    RAISE EXCEPTION 'Stale head coach edit allowed';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  SELECT p INTO row_data FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-edit';
  IF row_data->>'ownerId' IS DISTINCT FROM '00000000-0000-4000-8000-000000000002' OR row_data#>>'{data,name}' IS DISTINCT FROM 'Head coach edit'
  THEN RAISE EXCEPTION 'Head coach edit changed program ownership'; END IF;
  -- The trainer keeps editing their own program after the head coach.
  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
  IF public.pf_save_trainer_program('qa-head-edit',2,program) IS DISTINCT FROM 3::bigint THEN RAISE EXCEPTION 'Trainer lost edit access'; END IF;
END $test$;
RESET ROLE;
ROLLBACK;
