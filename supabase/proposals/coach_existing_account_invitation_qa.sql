
DO $qa$
DECLARE head_id uuid; head_email text; cid uuid; orphan uuid:='c0000000-0000-4000-8000-000000000076'; addr text:='pf-orphan-coach-76@qa.invalid'; denied boolean;
BEGIN
 IF EXISTS(SELECT 1 FROM private.settings WHERE key='coach_email') OR EXISTS(SELECT 1 FROM auth.users WHERE id=orphan OR email=addr) THEN RAISE EXCEPTION 'QA fixture collision'; END IF;
 SELECT u.id,u.email INTO STRICT head_id,head_email FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL ORDER BY u.id LIMIT 1;
 SELECT u.id INTO STRICT cid FROM auth.users u JOIN public.profiles p ON p.id=u.id JOIN public.clients c ON c.id=p.client_id WHERE p.role='client' AND u.email_confirmed_at IS NOT NULL LIMIT 1;
 INSERT INTO auth.users(id,email,email_confirmed_at) VALUES(orphan,addr,now());
 INSERT INTO public.profiles(id,role,display_name,client_id) VALUES(orphan,'client','QA orphan','pf-missing-client-76');
 INSERT INTO private.settings(key,value) VALUES('coach_email',head_email);
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 IF NOT public.pf_manage_trainer('invite',addr,NULL) THEN RAISE EXCEPTION 'invite failed'; END IF;
 IF NOT public.pf_trainer_is_allowed(addr) THEN RAISE EXCEPTION 'send not allowed'; END IF;
 IF EXISTS(SELECT 1 FROM private.coach_allowlist WHERE email=addr) OR (SELECT role FROM public.profiles WHERE id=orphan)<>'client' THEN RAISE EXCEPTION 'premature grant'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.pf_list_trainers_v2() x WHERE x.email=addr AND x.existing_invitation) THEN RAISE EXCEPTION 'missing status'; END IF;
 PERFORM set_config('request.jwt.claim.sub',cid::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'wrong user accepted'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 IF NOT public.pf_cancel_trainer_invite(addr) THEN RAISE EXCEPTION 'cancel failed'; END IF;
 PERFORM set_config('request.jwt.claim.sub',orphan::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'cancelled invite accepted'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_trainer('invite',addr,NULL);
 UPDATE private.coach_role_invites SET expires_at=now()-interval '1 second' WHERE user_id=orphan;
 PERFORM set_config('request.jwt.claim.sub',orphan::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'expired invite accepted'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_trainer('invite',addr,NULL);
 PERFORM set_config('request.jwt.claim.sub',orphan::text,true);
 IF NOT public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'accept failed'; END IF;
 IF NOT private.basic_is_coach() OR NOT EXISTS(SELECT 1 FROM public.profiles WHERE id=orphan AND role='coach' AND client_id IS NULL) THEN RAISE EXCEPTION 'coach access missing'; END IF;
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'replay succeeded'; END IF;
 IF has_function_privilege('anon','public.pf_accept_coach_invite()','execute') THEN RAISE EXCEPTION 'anon granted'; END IF;
END $qa$;
SELECT 'PASS: grant, no premature promotion, status, wrong identity, cancel, expiry, accept, replay, anon denied' AS result;
