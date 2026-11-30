
DO $qa$
DECLARE head_id uuid; head_email text; client_uid uuid; client_email text; new_uid uuid:='c0000000-0000-4000-8000-000000000077'; old_uid uuid:='c0000000-0000-4000-8000-000000000078'; addr text:='pf-new-coach-77@qa.invalid'; old_addr text:='pf-old-coach-77@qa.invalid';
BEGIN
 IF EXISTS(SELECT 1 FROM private.settings WHERE key='coach_email') OR EXISTS(SELECT 1 FROM auth.users WHERE id IN (new_uid,old_uid) OR email IN (addr,old_addr)) THEN RAISE EXCEPTION 'QA fixture collision'; END IF;
 SELECT u.id,u.email INTO STRICT head_id,head_email FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL ORDER BY u.id LIMIT 1;
 SELECT u.id,u.email INTO STRICT client_uid,client_email FROM auth.users u JOIN public.profiles p ON p.id=u.id JOIN public.clients c ON c.id=p.client_id WHERE p.role='client' AND u.email_confirmed_at IS NOT NULL LIMIT 1;
 INSERT INTO private.settings(key,value) VALUES('coach_email',head_email);
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 BEGIN PERFORM public.pf_manage_trainer('invite',client_email,NULL); RAISE EXCEPTION 'active client was invited'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 IF NOT public.pf_manage_trainer('invite',addr,NULL) THEN RAISE EXCEPTION 'new grant failed'; END IF;
 IF NOT public.pf_trainer_is_allowed(addr) OR public.signup_role(addr) IS NOT NULL THEN RAISE EXCEPTION 'new grant not safe'; END IF;
 INSERT INTO auth.users(id,email) VALUES(new_uid,addr);
 IF NOT public.pf_bind_coach_invite(addr,new_uid) THEN RAISE EXCEPTION 'bind failed'; END IF;
 IF EXISTS(SELECT 1 FROM public.profiles WHERE id=new_uid) THEN RAISE EXCEPTION 'premature profile'; END IF;
 PERFORM set_config('request.jwt.claim.sub',new_uid::text,true);
 IF public.pf_coach_invite_pending() OR public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'unverified accepted'; END IF;
 UPDATE auth.users SET email_confirmed_at=now() WHERE id=new_uid;
 IF NOT public.pf_coach_invite_pending() OR public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'password gate failed'; END IF;
 UPDATE auth.users SET encrypted_password='qa-only-fixture' WHERE id=new_uid;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 IF NOT public.pf_cancel_trainer_invite(addr) THEN RAISE EXCEPTION 'cancel failed'; END IF;
 PERFORM set_config('request.jwt.claim.sub',new_uid::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'cancelled accepted'; END IF;
 -- A cancelled new grant leaves a profile-less Auth identity; re-invite requires a safe explicit new grant.
 -- Restore the synthetic fixture for the positive flow, never a real account.
 DELETE FROM auth.users WHERE id=new_uid;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_trainer('invite',addr,NULL);
 INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password) VALUES(new_uid,addr,now(),'qa-only-fixture');
 IF NOT public.pf_bind_coach_invite(addr,new_uid) THEN RAISE EXCEPTION 'rebind failed'; END IF;
 PERFORM set_config('request.jwt.claim.sub',client_uid::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'wrong identity accepted'; END IF;
 PERFORM set_config('request.jwt.claim.sub',new_uid::text,true);
 IF NOT public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'new accept failed'; END IF;
 IF NOT private.basic_is_coach() OR public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'new role or replay failed'; END IF;
 INSERT INTO auth.users(id,email,email_confirmed_at,encrypted_password) VALUES(old_uid,old_addr,now(),'qa-existing-password');
 INSERT INTO public.profiles(id,role,display_name,client_id) VALUES(old_uid,'client','QA old','missing-77');
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_trainer('invite',old_addr,NULL);
 IF NOT public.pf_bind_coach_invite(old_addr,old_uid) THEN RAISE EXCEPTION 'existing bind failed'; END IF;
 UPDATE private.coach_role_invites SET expires_at=now()-interval '1 second' WHERE user_id=old_uid;
 PERFORM set_config('request.jwt.claim.sub',old_uid::text,true);
 IF public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'expired accepted'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_trainer('invite',old_addr,NULL);
 PERFORM set_config('request.jwt.claim.sub',old_uid::text,true);
 IF NOT public.pf_accept_coach_invite() THEN RAISE EXCEPTION 'existing accept failed'; END IF;
 IF NOT private.basic_is_coach() OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=old_uid AND encrypted_password='qa-existing-password') THEN RAISE EXCEPTION 'existing identity/password changed'; END IF;
 IF has_function_privilege('authenticated','public.pf_bind_coach_invite(text,uuid)','EXECUTE') OR has_function_privilege('anon','public.pf_accept_coach_invite()','EXECUTE') THEN RAISE EXCEPTION 'RPC permissions'; END IF;
END $qa$;
SELECT 'PASS: one-email new and existing invitations, verified password gate, active client blocked, cancellation, expiry, wrong identity, replay, identity preserved' AS result;
