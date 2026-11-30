-- QA only, in a transaction with the proposal and existing cancellation DDL; rollback mandatory.
DO $test$
DECLARE head_id uuid; head_email text; client_email text; fresh_email text:='pf-invite-guard-20261130@qa.invalid'; denied boolean;
BEGIN
 IF EXISTS(SELECT 1 FROM private.settings WHERE key='coach_email') THEN RAISE EXCEPTION 'Expected QA without head coach setting'; END IF;
 SELECT u.id,u.email INTO STRICT head_id,head_email FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL ORDER BY u.id LIMIT 1;
 SELECT u.email INTO STRICT client_email FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE p.role='client' AND u.email_confirmed_at IS NOT NULL ORDER BY u.id LIMIT 1;
 IF EXISTS(SELECT 1 FROM private.coach_allowlist WHERE email=fresh_email) OR EXISTS(SELECT 1 FROM auth.users WHERE email=fresh_email) OR EXISTS(SELECT 1 FROM public.clients WHERE email=fresh_email) THEN RAISE EXCEPTION 'QA fixture collision'; END IF;
 INSERT INTO private.settings(key,value) VALUES('coach_email',head_email);
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM set_config('request.jwt.claims',json_build_object('sub',head_id,'role','authenticated')::text,true);
 IF NOT public.pf_head_coach() THEN RAISE EXCEPTION 'Head fixture unavailable'; END IF;
 denied:=false;
 BEGIN PERFORM public.pf_manage_trainer('invite',client_email,NULL); EXCEPTION WHEN SQLSTATE 'PT409' THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'Client conflict not rejected'; END IF;
 INSERT INTO private.coach_allowlist(email) VALUES(lower(client_email)) ON CONFLICT DO NOTHING;
 IF public.pf_trainer_is_allowed(client_email) THEN RAISE EXCEPTION 'Existing conflicting grant still sends'; END IF;
 IF NOT public.pf_manage_trainer('invite',fresh_email,NULL) THEN RAISE EXCEPTION 'New grant rejected'; END IF;
 IF NOT public.pf_trainer_is_allowed(fresh_email) THEN RAISE EXCEPTION 'New invite not allowed'; END IF;
 IF NOT public.pf_manage_trainer('invite',fresh_email,NULL) THEN RAISE EXCEPTION 'Duplicate grant not idempotent'; END IF;
 IF NOT public.pf_cancel_trainer_invite(fresh_email) THEN RAISE EXCEPTION 'Cancellation failed'; END IF;
 IF public.pf_trainer_is_allowed(fresh_email) THEN RAISE EXCEPTION 'Cancellation not enforced'; END IF;
 PERFORM set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',true);
 PERFORM set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","role":"authenticated"}',true);
 denied:=false;
 BEGIN PERFORM public.pf_manage_trainer('invite',fresh_email,NULL); EXCEPTION WHEN SQLSTATE '42501' THEN denied:=true; END;
 IF NOT denied OR public.pf_trainer_is_allowed(fresh_email) THEN RAISE EXCEPTION 'Unauthorized grant'; END IF;
END;
$test$;
SELECT 'PASS: conflict rejection, stale grant denial, new grant, repeat, cancellation, unauthorized denial' AS result;
