BEGIN;
DO $qa_guard$ BEGIN IF to_regclass('private.qa_mail_outbox') IS NULL THEN RAISE EXCEPTION 'QA marker missing'; END IF; END $qa_guard$;
-- P0 optimization proposal, never auto-applied. No change to write policies,
-- grants, ownership, function definitions or stored workout history.
-- Exact production / QA predicates checked 2026-11-29.
DO $guard$
DECLARE p record;
BEGIN
 IF md5(pg_get_functiondef('private.can_manage_client(text)'::regprocedure)) <> '460251db50cbe2f2cc5e883d2d3655a8'
 OR md5(pg_get_functiondef('private.basic_is_coach()'::regprocedure)) <> '2dc661e707dafff92dbefcec0b673e8b'
 OR md5(pg_get_functiondef('private.my_client_id()'::regprocedure)) <> '641063751fc74795b049e763ace2f979'
 THEN RAISE EXCEPTION 'Reviewed ownership helper drift'; END IF;
 SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS qual,polwithcheck
 INTO STRICT p FROM pg_policy WHERE polrelid='public.workouts'::regclass AND polname='workouts scoped read';
 IF p.polcmd <> 'r' OR NOT p.polpermissive OR p.polroles IS DISTINCT FROM ARRAY[(SELECT oid FROM pg_roles WHERE rolname='authenticated')]::oid[]
 OR p.polwithcheck IS NOT NULL OR p.qual IS DISTINCT FROM '(private.can_manage_client(client_id) OR (client_id = private.my_client_id()))'
 THEN RAISE EXCEPTION 'Reviewed workout read policy drift'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='public.clients'::regclass AND polname='clients scoped read'
 AND polcmd='r' AND polpermissive AND polroles=ARRAY[(SELECT oid FROM pg_roles WHERE rolname='authenticated')]::oid[]
 AND pg_get_expr(polqual,polrelid)='((( SELECT private.basic_is_coach() AS basic_is_coach) AND (coach_id = ( SELECT auth.uid() AS uid))) OR (id = ( SELECT private.my_client_id() AS my_client_id)))')
 THEN RAISE EXCEPTION 'Reviewed client read policy drift'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='public.clients'::regclass AND relrowsecurity)
 OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='public.workouts'::regclass AND relrowsecurity)
 THEN RAISE EXCEPTION 'RLS not enabled'; END IF;
END $guard$;
-- Evaluate identity once per statement, then use a set of owned client IDs
-- instead of a SECURITY DEFINER lookup for every workout row.
ALTER POLICY "workouts scoped read" ON public.workouts USING (
 ((SELECT private.basic_is_coach()) AND client_id IN (
   SELECT c.id FROM public.clients c WHERE c.coach_id=(SELECT auth.uid())
 ))
 OR client_id=(SELECT private.my_client_id())
);
DO $qa$ BEGIN IF to_regclass('private.qa_mail_outbox') IS NULL THEN RAISE EXCEPTION 'QA marker missing'; END IF; END $qa$;
DO $fixture$
DECLARE a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); m uuid:=gen_random_uuid(); o uuid:=gen_random_uuid();
 ca text:='pf-perf-'||a::text; cb text:='pf-perf-'||b::text; wa text:='pf-w-'||a::text; wb text:='pf-w-'||b::text;
 ea text:='pf-perf-'||a::text||'@qa.invalid'; eb text:='pf-perf-'||b::text||'@qa.invalid'; em text:='pf-perf-'||m::text||'@qa.invalid';
 actor uuid; expected text[]; got text[];
BEGIN
 INSERT INTO private.coach_allowlist(email) VALUES(ea),(eb);
 INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,aud,role) VALUES(a,ea,now(),'{}','authenticated','authenticated'),(b,eb,now(),'{}','authenticated','authenticated'),(o,'pf-perf-'||o::text||'@qa.invalid',now(),'{}','authenticated','authenticated');
 PERFORM set_config('request.jwt.claim.sub',a::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',a,'role','authenticated')::text,true);
 INSERT INTO public.clients(id,email,coach_id,data) VALUES(ca,em,a,'{"name":"Synthetic A"}');
 INSERT INTO public.workouts(id,client_id,date,data) VALUES(wa,ca,current_date,'{"title":"Synthetic A","status":"planned","blocks":[]}');
 PERFORM set_config('request.jwt.claim.sub',b::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',b,'role','authenticated')::text,true);
 INSERT INTO public.clients(id,email,coach_id,data) VALUES(cb,'pf-perf-'||gen_random_uuid()::text||'@qa.invalid',b,'{"name":"Synthetic B"}');
 INSERT INTO public.workouts(id,client_id,date,data) VALUES(wb,cb,current_date,'{"title":"Synthetic B","status":"planned","blocks":[]}');
 INSERT INTO auth.users(id,email,email_confirmed_at,raw_user_meta_data,aud,role) VALUES(m,em,now(),'{}','authenticated','authenticated');
 FOREACH actor IN ARRAY ARRAY[a,b,m,o] LOOP
   PERFORM set_config('request.jwt.claim.sub',actor::text,true);
   PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',actor,'role','authenticated')::text,true);
   expected:=CASE WHEN actor=a OR actor=m THEN ARRAY[wa] WHEN actor=b THEN ARRAY[wb] ELSE ARRAY[]::text[] END;
   EXECUTE 'SET LOCAL ROLE authenticated';
   SELECT coalesce(array_agg(id ORDER BY id),ARRAY[]::text[]) INTO got FROM public.workouts WHERE id IN (wa,wb);
   EXECUTE 'RESET ROLE';
   IF got IS DISTINCT FROM expected THEN RAISE EXCEPTION 'QA scope mismatch'; END IF;
 END LOOP;
 DELETE FROM private.coach_allowlist WHERE email=ea;
 PERFORM set_config('request.jwt.claim.sub',a::text,true);
 PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',a,'role','authenticated')::text,true);
 EXECUTE 'SET LOCAL ROLE authenticated';
 SELECT coalesce(array_agg(id ORDER BY id),ARRAY[]::text[]) INTO got FROM public.workouts WHERE id IN (wa,wb);
 EXECUTE 'RESET ROLE';
 IF cardinality(got)<>0 THEN RAISE EXCEPTION 'Revoked coach retained access'; END IF;
END $fixture$;
SELECT 'PASS: coach A, coach B, client, outsider and revoked coach scopes' AS outcome;

ROLLBACK;
