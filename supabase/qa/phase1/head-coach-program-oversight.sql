-- Synthetic disposable fixture only.
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',true);
DO $test$
DECLARE draft jsonb; row_data jsonb; actor uuid;
BEGIN
  SELECT data || jsonb_build_object('id','qa-head-review','name','Saved trainer design') INTO draft FROM public.program_templates WHERE id='qa-library';
  draft:=jsonb_set(draft,'{library,status}','"draft"');
  IF public.pf_save_trainer_program('qa-head-review',NULL,draft) IS DISTINCT FROM 1::bigint THEN RAISE EXCEPTION 'Trainer draft not saved'; END IF;
  SELECT p INTO row_data FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-review';
  IF row_data->>'editable' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'Owner lost edit access'; END IF;
  PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
  SELECT p INTO row_data FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-review';
  IF row_data IS NULL OR row_data->>'editable' IS DISTINCT FROM 'false' OR row_data->'data' IS DISTINCT FROM draft OR row_data->>'designer' IS DISTINCT FROM 'Trainer A' THEN RAISE EXCEPTION 'Head Coach cannot review exact saved draft read-only'; END IF;
  BEGIN
    PERFORM public.pf_save_trainer_program('qa-head-review',1,draft);
    RAISE EXCEPTION 'Head Coach edited another trainer draft';
  EXCEPTION WHEN SQLSTATE '40001' THEN NULL; END;
  BEGIN
    PERFORM public.pf_assign_trainer_program('ba000000-0000-0000-0000-000000000099','qa-head-review',1,'client-a',DATE '2027-01-04',ARRAY[0],1,'weeks',ARRAY[DATE '2027-01-04'],'{}',coalesce((public.pf_get_training_context('client-a')->>'version')::bigint,0));
    RAISE EXCEPTION 'Head Coach assigned a draft';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
  FOREACH actor IN ARRAY ARRAY['00000000-0000-4000-8000-000000000003'::uuid,'00000000-0000-4000-8000-000000000005'::uuid,'ba000000-0000-0000-0000-000000000002'::uuid] LOOP
    PERFORM set_config('request.jwt.claim.sub',actor::text,true);
    IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-review') THEN RAISE EXCEPTION 'Draft leaked outside owner/Head Coach boundary'; END IF;
  END LOOP;
END $test$;
RESET ROLE;
UPDATE public.org_members SET deactivated_at=now() WHERE user_id='00000000-0000-4000-8000-000000000002';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
DO $test$ BEGIN
  IF EXISTS (SELECT FROM jsonb_array_elements(public.pf_list_trainer_programs()) p WHERE p#>>'{data,id}'='qa-head-review') THEN RAISE EXCEPTION 'Inactive trainer draft exposed'; END IF;
END $test$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $test$ BEGIN
  BEGIN PERFORM public.pf_list_trainer_programs(); RAISE EXCEPTION 'Anonymous listing allowed';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL; END;
END $test$;
ROLLBACK;
