-- Removed coaches may be invited again; no account or historical data is deleted.
-- Apply atomically only against the reviewed baseline, after isolated QA.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('public.pf_accept_coach_invite()'::regprocedure)) <> 'b993311c2d0892076e7e220cdf89d4c1'
 OR md5(pg_get_functiondef('public.pf_coach_invite_pending()'::regprocedure)) <> '3d4a850eb1551d6193665477d564467b'
 OR md5(pg_get_functiondef('public.pf_manage_team_coach(uuid,text,text)'::regprocedure)) <> 'dc23ddbd418a4fc96cbee88eb1056f18'
 OR md5(pg_get_functiondef('public.pf_manage_trainer(text,text,text)'::regprocedure)) <> 'b6f29d2903ba2406c7b06e472b5ddae4'
 OR md5(pg_get_functiondef('private.pf_orphan_coach_eligible(uuid,text)'::regprocedure)) <> 'a10224c26c096b5ad3258ee9641795eb'
 THEN RAISE EXCEPTION 'Coach re-invite baseline drifted'; END IF;
END $guard$;
CREATE FUNCTION private.pf_removed_coach_invite_session(uid uuid, grant_expires timestamptz)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT EXISTS (
   SELECT 1 FROM auth.sessions s
   WHERE s.user_id=uid AND s.id::text=auth.jwt()->>'session_id'
     AND s.created_at>=grant_expires-interval '7 days'
     AND (s.not_after IS NULL OR s.not_after>now())
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(auth.jwt()->'amr')='array' THEN auth.jwt()->'amr' ELSE '[]'::jsonb END
     ) a WHERE a->>'method' IN ('otp','magiclink'))
 );
$f$;
REVOKE ALL ON FUNCTION private.pf_removed_coach_invite_session(uuid,timestamptz) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.pf_orphan_coach_eligible(uid uuid, addr text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS (
 SELECT 1 FROM auth.users u JOIN public.profiles p ON p.id=u.id
 WHERE u.id=uid AND lower(u.email)=addr AND u.email_confirmed_at IS NOT NULL
 AND NOT u.is_anonymous AND p.role IN ('client','removed_coach')
 AND (p.role='client' OR (p.client_id IS NULL
   AND NOT EXISTS(SELECT 1 FROM private.settings s WHERE s.key='coach_email' AND lower(s.value)=addr)
   AND NOT EXISTS(SELECT 1 FROM private.coach_allowlist a WHERE a.email IN (addr,private.pf_coach_mail_alias(addr)))
   AND NOT EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.coach_id=uid AND j.status<>'completed')))
 AND NOT EXISTS(SELECT 1 FROM public.clients c WHERE c.id=p.client_id OR c.coach_id=uid OR lower(c.email) IN (addr, CASE WHEN addr LIKE '%@gmail.com' THEN regexp_replace(addr,'@gmail[.]com$','@googlemail.com') WHEN addr LIKE '%@googlemail.com' THEN regexp_replace(addr,'@googlemail[.]com$','@gmail.com') ELSE addr END))
 AND NOT EXISTS(SELECT 1 FROM public.coach_client_assignments x WHERE x.client_id=p.client_id OR x.coach_id=uid)
 AND NOT EXISTS(SELECT 1 FROM public.coach_messages x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.coach_notes_secure x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.credit_redemptions x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.favorite_meals x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.food_entries x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.food_items x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.messages x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.posture_public_reports x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.posture_reviews_secure x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.referral_codes x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM public.workouts x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM private.client_deletion_jobs x WHERE x.client_id=p.client_id)
 AND NOT EXISTS(SELECT 1 FROM private.client_deletion_leases x WHERE x.client_id=p.client_id)
 );
$function$;

CREATE OR REPLACE FUNCTION public.pf_manage_trainer(p_action text, p_email text, p_client_id text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE addr text:=lower(trim(p_email)); alt text; uid uuid; pending private.coach_email_invites%ROWTYPE;
BEGIN
 IF NOT public.pf_head_coach() OR p_action IS DISTINCT FROM 'invite' THEN RAISE EXCEPTION 'Head coach invitation only' USING ERRCODE='42501'; END IF;
 IF addr IS NULL OR addr !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' OR length(addr)>254 THEN RAISE EXCEPTION 'Invalid email' USING ERRCODE='22023'; END IF;
 alt:=private.pf_coach_mail_alias(addr);
 PERFORM pg_advisory_xact_lock(hashtextextended('pf:team-lifecycle',0));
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
$function$;

CREATE OR REPLACE FUNCTION public.pf_coach_invite_pending()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
 SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=auth.uid() AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous AND (
 EXISTS(SELECT 1 FROM private.coach_email_invites i WHERE i.user_id=u.id AND i.email=lower(u.email) AND i.expires_at>now() AND private.pf_new_coach_eligible(u.id,i.email))
 OR EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.user_id=u.id AND i.email=lower(u.email) AND i.expires_at>now() AND private.pf_orphan_coach_eligible(u.id,i.email)
 AND (NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=u.id AND p.role='removed_coach') OR private.pf_removed_coach_invite_session(u.id,i.expires_at)))));
$function$;

CREATE OR REPLACE FUNCTION public.pf_accept_coach_invite()
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE uid uuid:=auth.uid(); addr text; new_pending private.coach_email_invites%ROWTYPE; old_pending private.coach_role_invites%ROWTYPE;
BEGIN
 IF uid IS NULL THEN RETURN false; END IF;
 SELECT lower(u.email) INTO addr FROM auth.users u WHERE u.id=uid AND u.email_confirmed_at IS NOT NULL AND length(coalesce(u.encrypted_password,''))>0 AND NOT u.is_anonymous;
 IF addr IS NULL THEN RETURN false; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pf:team-lifecycle',0));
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
 IF EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=uid AND p.role='removed_coach')
 AND NOT private.pf_removed_coach_invite_session(uid,old_pending.expires_at) THEN RETURN false; END IF;
 INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
 UPDATE public.profiles SET role='coach',client_id=NULL WHERE id=uid AND role IN ('client','removed_coach');
 IF NOT FOUND THEN RAISE EXCEPTION 'Account changed; retry invitation'; END IF;
 DELETE FROM private.coach_role_invites WHERE user_id=uid;
 RETURN true;
END;
$function$;

CREATE OR REPLACE FUNCTION public.pf_manage_team_coach(p_coach_id uuid, p_action text, p_display_name text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE target_role text; addr text; target_is_head boolean;
BEGIN
 IF NOT public.pf_head_coach() OR NOT private.basic_is_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('pf:team-lifecycle',0));
 -- Prevent new roster rows appearing while revoking coach access.
 LOCK TABLE public.clients IN SHARE ROW EXCLUSIVE MODE;
 SELECT p.role,lower(u.email) INTO target_role,addr FROM public.profiles p JOIN auth.users u ON u.id=p.id
 WHERE p.id=p_coach_id AND p.role IN ('coach','archived_coach','removed_coach') FOR UPDATE OF p;
 IF NOT FOUND OR addr IS NULL THEN RAISE EXCEPTION 'Coach not found' USING ERRCODE='PT409'; END IF;
 SELECT EXISTS(SELECT 1 FROM private.settings s WHERE s.key='coach_email' AND lower(s.value)=addr) INTO target_is_head;
 IF p_action='rename' THEN
  IF p_display_name IS NULL OR length(trim(p_display_name)) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Enter a name of 1–100 characters' USING ERRCODE='22023'; END IF;
  UPDATE public.profiles SET display_name=trim(p_display_name) WHERE id=p_coach_id;
 ELSIF p_action IN ('archive','remove') THEN
  IF target_is_head OR p_coach_id=auth.uid() THEN RAISE EXCEPTION 'Head coach cannot be archived or removed' USING ERRCODE='42501'; END IF;
  IF p_action='archive' AND target_role<>'coach' OR p_action='remove' AND target_role NOT IN ('coach','archived_coach') THEN RAISE EXCEPTION 'Coach state changed; refresh' USING ERRCODE='PT409'; END IF;
  IF EXISTS(SELECT 1 FROM public.clients WHERE coach_id=p_coach_id)
   OR EXISTS(SELECT 1 FROM private.client_deletion_jobs WHERE coach_id=p_coach_id AND status<>'completed')
  THEN RAISE EXCEPTION 'Transfer all clients and resolve pending deletions first' USING ERRCODE='PT409'; END IF;
  DELETE FROM private.coach_allowlist WHERE email=addr;
  UPDATE public.profiles SET role=CASE WHEN p_action='archive' THEN 'archived_coach' ELSE 'removed_coach' END WHERE id=p_coach_id;
 ELSIF p_action='restore' THEN
  IF target_role <> 'archived_coach' OR NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p_coach_id AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous)
   OR EXISTS(SELECT 1 FROM public.clients c WHERE lower(c.email)=addr)
   OR EXISTS(SELECT 1 FROM private.coach_allowlist a WHERE a.email=private.pf_coach_mail_alias(addr) AND a.email<>addr)
  THEN RAISE EXCEPTION 'Coach cannot be restored; review account conflict' USING ERRCODE='PT409'; END IF;
  INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
  UPDATE public.profiles SET role='coach' WHERE id=p_coach_id;
 ELSE RAISE EXCEPTION 'Unknown team action' USING ERRCODE='22023'; END IF;
 INSERT INTO private.coach_team_audit(actor_id,action,subject_id) VALUES(auth.uid(),p_action,p_coach_id);
 RETURN true;
END;
$function$;

COMMIT;
