BEGIN;
DO $guard$ BEGIN IF to_regclass('private.qa_mail_outbox') IS NULL THEN RAISE EXCEPTION 'QA marker missing'; END IF; END $guard$;
-- Reviewed P0 proposal. Never automatically apply to Production.
DO $pf_integrity$
DECLARE r record; fn regprocedure; before_ddl text; next_ddl text; actual_ddl text; old_owner oid; old_acl aclitem[]; old_cfg text[]; old_sec boolean;
BEGIN
 FOR r IN SELECT * FROM (VALUES
 ('public.save_workout_results_secure(text,text,timestamptz,jsonb)',
  'caef63a80dfed45a696054f50225fa1e',
  $old$IF (p_results ? 'status') AND (p_results->>'status') NOT IN ('planned','completed','missed') THEN$old$,
  $new$IF jsonb_typeof(p_results->'status') IS DISTINCT FROM 'string' OR (p_results->>'status') NOT IN ('planned','completed','missed') THEN$new$,
  $old2$-- All prescribed set numbers must match, and each set has only the logging fields.$old2$,
  $new2$-- Reject duplicate or omitted set numbers, including repeated valid numbers.
   IF (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
      IS DISTINCT FROM
      (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(b->'loggedSets') s)
      OR (SELECT count(DISTINCT s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
         <> jsonb_array_length(patch->'loggedSets') THEN
     RAISE EXCEPTION 'Set numbers must match prescription exactly' USING ERRCODE='22023';
   END IF;
   -- All prescribed set numbers must match, and each set has only the logging fields.$new2$),
 ('public.pf_publish_posture_review(text,text)',
  '994dc7e8a6c6b328fbaa276de028e4c7',
  $old$doc->>'summaryApprovedByCoach' <> 'true'$old$,
  $new$doc->>'summaryApprovedByCoach' IS DISTINCT FROM 'true'$new$,
  $old2$chosen->>'summaryApprovedByCoach' <> 'true'$old2$,
  $new2$chosen->>'summaryApprovedByCoach' IS DISTINCT FROM 'true'$new2$)
 ) AS v(signature,expected_hash,old1,new1,old2,new2)
 LOOP
   fn:=to_regprocedure(r.signature);
   IF fn IS NULL THEN RAISE EXCEPTION 'Missing function: %',r.signature; END IF;
   SELECT pg_get_functiondef(oid),proowner,proacl,proconfig,prosecdef
      INTO before_ddl,old_owner,old_acl,old_cfg,old_sec FROM pg_proc WHERE oid=fn;
   IF NOT old_sec OR NOT ('search_path=""'=ANY(old_cfg)) THEN RAISE EXCEPTION 'Unexpected function security configuration: %',r.signature; END IF;
   IF md5(before_ddl)<>r.expected_hash THEN
     IF md5(replace(replace(before_ddl,r.new1,r.old1),r.new2,r.old2))=r.expected_hash THEN CONTINUE; END IF;
     RAISE EXCEPTION 'Source drift: %',r.signature;
   END IF;
   IF (length(before_ddl)-length(replace(before_ddl,r.old1,'')))/length(r.old1)<>1 OR
      (length(before_ddl)-length(replace(before_ddl,r.old2,'')))/length(r.old2)<>1
      THEN RAISE EXCEPTION 'Unexpected patch location: %',r.signature; END IF;
   next_ddl:=replace(replace(before_ddl,r.old1,r.new1),r.old2,r.new2);
   EXECUTE next_ddl;
   SELECT pg_get_functiondef(oid) INTO actual_ddl FROM pg_proc WHERE oid=fn;
   IF actual_ddl IS DISTINCT FROM next_ddl OR EXISTS(SELECT 1 FROM pg_proc WHERE oid=fn AND (proowner IS DISTINCT FROM old_owner OR proacl IS DISTINCT FROM old_acl OR proconfig IS DISTINCT FROM old_cfg OR prosecdef IS DISTINCT FROM old_sec)) THEN
     RAISE EXCEPTION 'Function metadata or body drift: %',r.signature;
   END IF;
 END LOOP;
END
$pf_integrity$;
-- QA-only transaction. No persistent fixture rows.
DO $qa_guard$ BEGIN IF to_regclass('private.qa_mail_outbox') IS NULL THEN RAISE EXCEPTION 'QA marker missing'; END IF; END $qa_guard$;
DO $fixture$
DECLARE coach uuid:=gen_random_uuid(); member uuid:=gen_random_uuid();
  cid text:='pf-p0-'||gen_random_uuid()::text; wid text:='pf-p0-w-'||gen_random_uuid()::text;
  ce text; me text; version timestamptz; result jsonb; before_data jsonb; n int:=0;
BEGIN
 ce:='pf-p0-'||coach::text||'@qa.invalid'; me:='pf-p0-'||member::text||'@qa.invalid';
 INSERT INTO private.coach_allowlist(email) VALUES(ce);
 INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,aud,role) VALUES(coach,ce,now(),'{}','authenticated','authenticated');
 PERFORM set_config('request.jwt.claim.sub',coach::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',coach,'role','authenticated')::text,true);
 IF NOT private.basic_is_coach() THEN RAISE EXCEPTION 'Synthetic coach did not link'; END IF;
 INSERT INTO public.clients(id,email,coach_id,data) VALUES(cid,me,coach,'{"name":"Synthetic","assessments":[{"id":"as-p0-fixture"}]}');
 INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,aud,role) VALUES(member,me,now(),'{}','authenticated','authenticated');
 INSERT INTO public.workouts(id,client_id,date,data) VALUES(wid,cid,current_date,'{"title":"Synthetic","status":"planned","blocks":[{"id":"b","loggedSets":[{"setNumber":1,"kg":null,"reps":null,"completed":false},{"setNumber":2,"kg":null,"reps":null,"completed":false}]}]}');
 SELECT updated_at,data INTO version,before_data FROM public.workouts WHERE id=wid;
 PERFORM set_config('request.jwt.claim.sub',member::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',member,'role','authenticated')::text,true);
 IF private.my_client_id() IS DISTINCT FROM cid THEN RAISE EXCEPTION 'Synthetic member did not link'; END IF;
 result:='{"status":"completed","blocks":[{"id":"b","loggedSets":[{"setNumber":1,"kg":40,"reps":8,"completed":true},{"setNumber":1,"kg":40,"reps":8,"completed":true}]}]}';
 BEGIN PERFORM public.save_workout_results_secure(wid,cid,version,result); RAISE EXCEPTION 'Duplicate set incorrectly accepted'; EXCEPTION WHEN SQLSTATE '22023' THEN n:=n+1; END;
 result:=jsonb_set(result,'{blocks,0,loggedSets,1,setNumber}','2');
 BEGIN PERFORM public.save_workout_results_secure(wid,cid,version,jsonb_set(result,'{status}','null')); RAISE EXCEPTION 'Null status incorrectly accepted'; EXCEPTION WHEN SQLSTATE '22023' THEN n:=n+1; END;
 IF NOT EXISTS(SELECT 1 FROM public.workouts WHERE id=wid AND updated_at=version AND data=before_data) THEN RAISE EXCEPTION 'Rejected data mutated workout'; END IF;
 PERFORM public.save_workout_results_secure(wid,cid,version,result);
 IF NOT EXISTS(SELECT 1 FROM public.workouts WHERE id=wid AND data->>'status'='completed') THEN RAISE EXCEPTION 'Valid result failed'; END IF;
 n:=n+1;
 PERFORM set_config('request.jwt.claim.sub',coach::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',coach,'role','authenticated')::text,true);
 INSERT INTO public.posture_reviews_secure(client_id,assessment_id,data) VALUES(cid,'draft','{"summary":"Synthetic approval test","observations":[]}');
 BEGIN PERFORM public.pf_publish_posture_review(cid,'as-p0-fixture'); RAISE EXCEPTION 'Unapproved posture report incorrectly accepted'; EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'Coach-approved summary required' THEN RAISE; END IF; n:=n+1; END;
 IF EXISTS(SELECT 1 FROM public.posture_public_reports WHERE client_id=cid) THEN RAISE EXCEPTION 'Unapproved report published'; END IF;
 UPDATE public.posture_reviews_secure SET data=jsonb_set(data,'{summaryApprovedByCoach}','true') WHERE client_id=cid AND assessment_id='draft';
 PERFORM public.pf_publish_posture_review(cid,'as-p0-fixture');
 IF NOT EXISTS(SELECT 1 FROM public.posture_public_reports WHERE client_id=cid AND assessment_id='as-p0-fixture') THEN RAISE EXCEPTION 'Approved report missing'; END IF;
 n:=n+1;
 IF n<>5 THEN RAISE EXCEPTION 'Unexpected test count'; END IF;
END $fixture$;
SELECT 'PASS: five QA integrity cases' AS result;

ROLLBACK;
