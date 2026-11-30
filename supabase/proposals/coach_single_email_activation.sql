SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('public.pf_manage_trainer(text,text,text)'::regprocedure)) <> 'b973d725be916c95eb8a32647e86eb65'
 OR md5(pg_get_functiondef('public.pf_trainer_is_allowed(text)'::regprocedure)) <> '8f7a230c668933532621a5a436f10a82'
 OR md5(pg_get_functiondef('public.pf_cancel_trainer_invite(text)'::regprocedure)) <> 'fb02dae01403a0b50ebb2aacb5b18501'
 OR md5(pg_get_functiondef('public.pf_list_trainers_v2()'::regprocedure)) <> 'b8309967a04b0817db61f234eee40f13'
 OR md5(pg_get_functiondef('public.pf_accept_coach_invite()'::regprocedure)) <> '597b7b3c8e30fce4c15dc23b027395bc' THEN RAISE EXCEPTION 'Coach invitation definitions drifted'; END IF;
END $guard$;

-- A new invitation does not create an authorization grant. The email token proves
-- ownership; acceptance is separate and atomic, after the owner chooses a password.
CREATE TABLE private.coach_email_invites (
 email text PRIMARY KEY,
 user_id uuid UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
ALTER TABLE private.coach_email_invites ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.coach_email_invites FROM PUBLIC, anon, authenticated;

CREATE FUNCTION private.pf_coach_mail_alias(addr text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO ''
AS $f$ SELECT CASE WHEN addr LIKE '%@gmail.com' THEN regexp_replace(addr,'@gmail[.]com$','@googlemail.com')
 WHEN addr LIKE '%@googlemail.com' THEN regexp_replace(addr,'@googlemail[.]com$','@gmail.com') ELSE addr END $f$;
REVOKE ALL ON FUNCTION private.pf_coach_mail_alias(text) FROM PUBLIC, anon, authenticated;

CREATE FUNCTION private.pf_new_coach_eligible(uid uuid, addr text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT NOT EXISTS (SELECT 1 FROM public.clients c WHERE lower(c.email) IN (addr,private.pf_coach_mail_alias(addr)) OR c.coach_id=uid)
 AND NOT EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) IN (addr,private.pf_coach_mail_alias(addr)) AND u.id IS DISTINCT FROM uid)
 AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id=uid)
 AND NOT EXISTS (SELECT 1 FROM private.coach_allowlist a WHERE a.email IN (addr,private.pf_coach_mail_alias(addr)))
 AND NOT EXISTS (SELECT 1 FROM private.coach_role_invites i WHERE i.email IN (addr,private.pf_coach_mail_alias(addr)))
 AND (uid IS NULL OR EXISTS(SELECT 1 FROM auth.users u WHERE u.id=uid AND lower(u.email)=addr AND NOT u.is_anonymous));
$f$;
REVOKE ALL ON FUNCTION private.pf_new_coach_eligible(uuid,text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.pf_manage_trainer(p_action text,p_email text,p_client_id text DEFAULT NULL::text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE addr text:=lower(trim(p_email)); alt text; uid uuid; pending private.coach_email_invites%ROWTYPE;
BEGIN
 IF NOT public.pf_head_coach() OR p_action IS DISTINCT FROM 'invite' THEN RAISE EXCEPTION 'Head coach invitation only' USING ERRCODE='42501'; END IF;
 IF addr IS NULL OR addr !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' OR length(addr)>254 THEN RAISE EXCEPTION 'Invalid email' USING ERRCODE='22023'; END IF;
 alt:=private.pf_coach_mail_alias(addr);
 PERFORM pg_advisory_xact_lock(hashtextextended(least(addr,alt),0));
 IF EXISTS(SELECT 1 FROM private.coach_email_invites i WHERE i.email=alt AND alt<>addr)
 OR EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.email=alt AND alt<>addr) THEN
  RAISE EXCEPTION 'Use the existing invitation email spelling' USING ERRCODE='PT409';
 END IF;
 SELECT u.id INTO uid FROM auth.users u WHERE lower(u.email)=addr;
 SELECT * INTO pending FROM private.coach_email_invites WHERE email=addr FOR UPDATE;
 IF FOUND THEN
  IF (pending.user_id IS NOT NULL AND pending.user_id IS DISTINCT FROM uid) OR NOT private.pf_new_coach_eligible(uid,addr) THEN RAISE EXCEPTION 'Invitation account changed or has a client conflict' USING ERRCODE='PT409'; END IF;
  UPDATE private.coach_email_invites SET expires_at=now()+interval '7 days' WHERE email=addr;
  RETURN true;
 END IF;
 IF uid IS NOT NULL AND private.pf_orphan_coach_eligible(uid,addr)
 AND NOT EXISTS(SELECT 1 FROM auth.users u WHERE lower(u.email)=alt AND u.id<>uid) THEN
  INSERT INTO private.coach_role_invites(user_id,email,expires_at) VALUES(uid,addr,now()+interval '7 days')
  ON CONFLICT(user_id) DO UPDATE SET email=excluded.email,expires_at=excluded.expires_at;
  RETURN true;
 END IF;
 IF uid IS NOT NULL THEN
  -- A cancelled or interrupted new invitation may leave a profile-less Auth account.
  -- Bind the next explicit grant to that exact identity; never delete/recreate it.
  IF NOT private.pf_new_coach_eligible(uid,addr) THEN RAISE EXCEPTION 'This account is already active or linked to client data. No account changed.' USING ERRCODE='PT409'; END IF;
  INSERT INTO private.coach_email_invites(email,user_id,expires_at) VALUES(addr,uid,now()+interval '7 days');
  RETURN true;
 END IF;
 -- An unused legacy grant may be replaced only when there is no existing user or roster.
 IF EXISTS(SELECT 1 FROM auth.users u WHERE lower(u.email) IN (addr,alt)) OR EXISTS(SELECT 1 FROM public.clients c WHERE lower(c.email) IN (addr,alt))
 OR EXISTS(SELECT 1 FROM private.coach_allowlist a WHERE a.email=alt AND alt<>addr) THEN RAISE EXCEPTION 'Existing account or client conflict' USING ERRCODE='PT409'; END IF;
 DELETE FROM private.coach_allowlist WHERE email=addr;
 IF NOT private.pf_new_coach_eligible(NULL,addr) THEN RAISE EXCEPTION 'Invitation conflict' USING ERRCODE='PT409'; END IF;
 INSERT INTO private.coach_email_invites(email,expires_at) VALUES(addr,now()+interval '7 days');
 RETURN true;
END;
$f$;

CREATE OR REPLACE FUNCTION public.pf_trainer_is_allowed(p_email text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT public.pf_head_coach() AND (
 EXISTS(SELECT 1 FROM private.coach_email_invites i LEFT JOIN auth.users u ON lower(u.email)=i.email
 WHERE i.email=lower(trim(p_email)) AND i.expires_at>now() AND (i.user_id IS NULL OR i.user_id=u.id) AND private.pf_new_coach_eligible(u.id,i.email))
 OR EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.email=lower(trim(p_email)) AND i.expires_at>now() AND private.pf_orphan_coach_eligible(i.user_id,i.email))
 );
$f$;

-- Only the trusted email service binds a newly generated Auth identity to the grant.
CREATE FUNCTION public.pf_bind_coach_invite(p_email text,p_uid uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE addr text:=lower(trim(p_email));
BEGIN
 IF p_uid IS NULL THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.user_id=p_uid AND i.email=addr AND i.expires_at>now() AND private.pf_orphan_coach_eligible(p_uid,addr)) THEN RETURN true; END IF;
 UPDATE private.coach_email_invites SET user_id=p_uid WHERE email=addr AND expires_at>now()
 AND (user_id IS NULL OR user_id=p_uid) AND private.pf_new_coach_eligible(p_uid,addr);
 RETURN FOUND;
END;
$f$;
REVOKE ALL ON FUNCTION public.pf_bind_coach_invite(text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pf_bind_coach_invite(text,uuid) TO service_role;

CREATE FUNCTION public.pf_coach_invite_pending()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=auth.uid() AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous AND (
 EXISTS(SELECT 1 FROM private.coach_email_invites i WHERE i.user_id=u.id AND i.email=lower(u.email) AND i.expires_at>now() AND private.pf_new_coach_eligible(u.id,i.email))
 OR EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.user_id=u.id AND i.email=lower(u.email) AND i.expires_at>now() AND private.pf_orphan_coach_eligible(u.id,i.email))));
$f$;
REVOKE ALL ON FUNCTION public.pf_coach_invite_pending() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_coach_invite_pending() TO authenticated;

CREATE OR REPLACE FUNCTION public.pf_accept_coach_invite()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE uid uuid:=auth.uid(); addr text; new_pending private.coach_email_invites%ROWTYPE; old_pending private.coach_role_invites%ROWTYPE;
BEGIN
 IF uid IS NULL THEN RETURN false; END IF;
 SELECT lower(u.email) INTO addr FROM auth.users u WHERE u.id=uid AND u.email_confirmed_at IS NOT NULL AND length(coalesce(u.encrypted_password,''))>0 AND NOT u.is_anonymous;
 IF addr IS NULL THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(least(addr,private.pf_coach_mail_alias(addr)),0));
 LOCK TABLE public.clients IN SHARE MODE;
 PERFORM 1 FROM auth.users WHERE id=uid AND lower(email)=addr AND email_confirmed_at IS NOT NULL AND length(coalesce(encrypted_password,''))>0 FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO new_pending FROM private.coach_email_invites WHERE email=addr AND user_id=uid FOR UPDATE;
 IF FOUND THEN
  IF new_pending.expires_at<=now() OR NOT private.pf_new_coach_eligible(uid,addr) THEN RETURN false; END IF;
  INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
  INSERT INTO public.profiles(id,role,display_name,client_id) VALUES(uid,'coach',split_part(addr,'@',1),NULL);
  DELETE FROM private.coach_email_invites WHERE email=addr;
  RETURN true;
 END IF;
 SELECT * INTO old_pending FROM private.coach_role_invites WHERE user_id=uid AND email=addr FOR UPDATE;
 IF NOT FOUND OR old_pending.expires_at<=now() THEN RETURN false; END IF;
 PERFORM 1 FROM public.profiles WHERE id=uid FOR UPDATE;
 IF NOT private.pf_orphan_coach_eligible(uid,addr) THEN RETURN false; END IF;
 INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
 UPDATE public.profiles SET role='coach',client_id=NULL WHERE id=uid AND role='client';
 IF NOT FOUND THEN RAISE EXCEPTION 'Account changed; retry invitation'; END IF;
 DELETE FROM private.coach_role_invites WHERE user_id=uid;
 RETURN true;
END;
$f$;

CREATE OR REPLACE FUNCTION public.pf_list_trainers_v2()
RETURNS TABLE(email text,coach_id uuid,display_name text,verified boolean,existing_invitation boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
BEGIN
 IF NOT public.pf_head_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 RETURN QUERY
 SELECT coalesce(a.email,i.email),a.coach_id,coalesce(a.display_name,p.display_name,''),coalesce(a.verified,u.email_confirmed_at IS NOT NULL,false),i.user_id IS NOT NULL
 FROM public.pf_list_trainers() a FULL JOIN private.coach_role_invites i ON i.email=a.email
 LEFT JOIN auth.users u ON u.id=i.user_id LEFT JOIN public.profiles p ON p.id=i.user_id
 UNION ALL SELECT n.email,NULL::uuid,''::text,false,false FROM private.coach_email_invites n
 ORDER BY 1;
END;
$f$;

CREATE OR REPLACE FUNCTION public.pf_cancel_trainer_invite(p_email text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE addr text:=lower(trim(p_email)); cancelled boolean;
BEGIN
 IF NOT public.pf_head_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 IF addr IS NULL OR addr='' THEN RAISE EXCEPTION 'Invalid email' USING ERRCODE='22023'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(least(addr,private.pf_coach_mail_alias(addr)),0));
 IF EXISTS(SELECT 1 FROM private.settings s WHERE s.key='coach_email' AND lower(s.value)=addr) OR EXISTS(SELECT 1 FROM auth.users u JOIN public.profiles p ON p.id=u.id WHERE lower(u.email)=addr AND p.role='coach') THEN RAISE EXCEPTION 'Existing coach cannot be cancelled' USING ERRCODE='42501'; END IF;
 DELETE FROM private.coach_email_invites WHERE email=addr;
 cancelled:=FOUND;
 DELETE FROM private.coach_role_invites WHERE email=addr;
 cancelled:=FOUND OR cancelled;
 DELETE FROM private.coach_allowlist WHERE email=addr;
 RETURN FOUND OR cancelled;
END;
$f$;
