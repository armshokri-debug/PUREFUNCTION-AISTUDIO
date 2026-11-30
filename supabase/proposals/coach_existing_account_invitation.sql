-- Existing-account coach invitation: explicit head grant, verified account acceptance.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
 IF md5(pg_get_functiondef('public.pf_manage_trainer(text,text,text)'::regprocedure)) <> 'dfce2f3fa93b213ceab40a5345c1c1f8'
 OR md5(pg_get_functiondef('public.pf_trainer_is_allowed(text)'::regprocedure)) <> 'abf7a1db4baeaf9c586acb9ef9db2a50'
 OR md5(pg_get_functiondef('public.pf_list_trainers()'::regprocedure)) <> '1490d95323e54e7ec674ed44f29fd989' THEN
 RAISE EXCEPTION 'Coach invitation functions drifted; review required';
 END IF;
END $guard$;
CREATE TABLE private.coach_role_invites (
 user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
 email text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL
);
ALTER TABLE private.coach_role_invites ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.coach_role_invites FROM PUBLIC, anon, authenticated;
CREATE FUNCTION private.pf_orphan_coach_eligible(uid uuid, addr text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 SELECT EXISTS (
 SELECT 1 FROM auth.users u JOIN public.profiles p ON p.id=u.id
 WHERE u.id=uid AND lower(u.email)=addr AND u.email_confirmed_at IS NOT NULL
 AND NOT u.is_anonymous AND p.role='client'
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
REVOKE ALL ON FUNCTION private.pf_orphan_coach_eligible(uuid,text) FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.pf_manage_trainer(p_action text,p_email text,p_client_id text DEFAULT NULL::text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
 addr text:=lower(trim(p_email));
 alt text;
 existing_uid uuid;
BEGIN
 IF NOT public.pf_head_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 IF p_action IS DISTINCT FROM 'invite' THEN
   RAISE EXCEPTION 'Client assignments are automatic and cannot be transferred' USING ERRCODE='42501';
 END IF;
 IF addr IS NULL OR addr !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' OR length(addr)>254 THEN
   RAISE EXCEPTION 'Invalid email' USING ERRCODE='22023';
 END IF;
 alt:=CASE WHEN addr LIKE '%@gmail.com' THEN regexp_replace(addr,'@gmail[.]com$','@googlemail.com')
           WHEN addr LIKE '%@googlemail.com' THEN regexp_replace(addr,'@googlemail[.]com$','@gmail.com')
           ELSE addr END;
 SELECT u.id INTO existing_uid FROM auth.users u WHERE lower(u.email)=addr;
 IF existing_uid IS NOT NULL THEN
   IF NOT private.pf_orphan_coach_eligible(existing_uid,addr)
   OR (alt<>addr AND EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email)=alt)) THEN
     RAISE EXCEPTION 'This account is an active coach, linked client or otherwise ineligible. No account changed.' USING ERRCODE='PT409';
   END IF;
   INSERT INTO private.coach_role_invites(user_id,email,expires_at) VALUES(existing_uid,addr,now()+interval '7 days')
   ON CONFLICT(user_id) DO UPDATE SET email=excluded.email, expires_at=excluded.expires_at;
   RETURN true;
 END IF;
 IF EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) IN (addr,alt))
 OR EXISTS (SELECT 1 FROM public.clients c WHERE lower(c.email) IN (addr,alt)) THEN
   RAISE EXCEPTION 'This email already belongs to an account or client record. Use a separate coach email. No account changed.' USING ERRCODE='PT409';
 END IF;
 IF alt<>addr AND EXISTS (SELECT 1 FROM private.coach_allowlist a WHERE a.email=alt) THEN
   RAISE EXCEPTION 'This mailbox already has an invitation under its other Google email domain. Use the existing invitation.' USING ERRCODE='PT409';
 END IF;
 INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
 RETURN true;
END;
$function$;
CREATE OR REPLACE FUNCTION public.pf_trainer_is_allowed(p_email text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
 WITH address AS (
   SELECT lower(trim(p_email)) AS addr
 ), aliases AS (
   SELECT addr, CASE WHEN addr LIKE '%@gmail.com' THEN regexp_replace(addr,'@gmail[.]com$','@googlemail.com')
                     WHEN addr LIKE '%@googlemail.com' THEN regexp_replace(addr,'@googlemail[.]com$','@gmail.com')
                     ELSE addr END AS alt FROM address
 )
 SELECT public.pf_head_coach() AND (EXISTS (
   SELECT 1 FROM aliases x JOIN private.coach_allowlist a ON a.email=x.addr
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) IN (x.addr,x.alt))
     AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE lower(c.email) IN (x.addr,x.alt))
     AND NOT EXISTS (SELECT 1 FROM private.coach_allowlist other WHERE other.email=x.alt AND x.alt<>x.addr)
 ) OR EXISTS(SELECT 1 FROM private.coach_role_invites i WHERE i.email=lower(trim(p_email)) AND i.expires_at>now() AND private.pf_orphan_coach_eligible(i.user_id,i.email)));
$function$;

CREATE FUNCTION public.pf_accept_coach_invite()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE uid uuid:=auth.uid(); pending private.coach_role_invites%ROWTYPE;
BEGIN
 IF uid IS NULL THEN RETURN false; END IF;
 SELECT * INTO pending FROM private.coach_role_invites WHERE user_id=uid FOR UPDATE;
 IF NOT FOUND OR pending.expires_at<=now() THEN RETURN false; END IF;
 -- Prevent roster creation or relinking during the eligibility check and transition.
 LOCK TABLE public.clients IN SHARE MODE;
 PERFORM 1 FROM public.profiles WHERE id=uid FOR UPDATE;
 IF NOT private.pf_orphan_coach_eligible(uid,pending.email) THEN
   RAISE EXCEPTION 'This invitation cannot change an active client account. Contact your head coach.' USING ERRCODE='PT409';
 END IF;
 INSERT INTO private.coach_allowlist(email) VALUES(pending.email) ON CONFLICT DO NOTHING;
 UPDATE public.profiles SET role='coach',client_id=NULL WHERE id=uid AND role='client';
 IF NOT FOUND THEN RAISE EXCEPTION 'Account changed; retry invitation'; END IF;
 DELETE FROM private.coach_role_invites WHERE user_id=uid;
 RETURN true;
END;
$function$;
REVOKE ALL ON FUNCTION public.pf_accept_coach_invite() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_accept_coach_invite() TO authenticated;
CREATE FUNCTION public.pf_list_trainers_v2()
RETURNS TABLE(email text,coach_id uuid,display_name text,verified boolean,existing_invitation boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $function$
BEGIN
 IF NOT public.pf_head_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 RETURN QUERY
 SELECT coalesce(a.email,i.email),a.coach_id,coalesce(a.display_name,p.display_name,''),coalesce(a.verified,u.email_confirmed_at IS NOT NULL,false),i.user_id IS NOT NULL
 FROM public.pf_list_trainers() a FULL JOIN private.coach_role_invites i ON i.email=a.email
 LEFT JOIN auth.users u ON u.id=i.user_id LEFT JOIN public.profiles p ON p.id=i.user_id
 ORDER BY 1;
END;
$function$;
REVOKE ALL ON FUNCTION public.pf_list_trainers_v2() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_list_trainers_v2() TO authenticated;
-- PROPOSAL ONLY: REVIEW AND TEST IN QA BEFORE PRODUCTION.
-- Cancels an unused coach invitation grant without deleting Auth users, profiles,
-- clients, workouts, or any other data. Must be applied BEFORE deploying the
-- frontend "Cancel invitation" action. Never allow automatic role promotion.
CREATE OR REPLACE FUNCTION public.pf_cancel_trainer_invite(p_email text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  addr text := lower(btrim(p_email));
  cancelled boolean;
BEGIN
  IF NOT public.pf_head_coach() THEN
    RAISE EXCEPTION 'Head coach only' USING ERRCODE = '42501';
  END IF;
  IF addr IS NULL OR addr = '' THEN
    RAISE EXCEPTION 'Invalid email' USING ERRCODE = '22023';
  END IF;

  -- Never revoke access for the head coach or any account whose profile is coach.
  IF EXISTS (
    SELECT 1 FROM private.settings s
    WHERE s.key = 'coach_email' AND lower(s.value) = addr
  ) OR EXISTS (
    SELECT 1 FROM auth.users u
    JOIN public.profiles p ON p.id = u.id
    WHERE lower(u.email) = addr AND p.role = 'coach'
  ) THEN
    RAISE EXCEPTION 'An existing coach account cannot be cancelled as an invitation'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM private.coach_role_invites WHERE email = addr;
  cancelled := FOUND;
  DELETE FROM private.coach_allowlist WHERE email = addr;
  RETURN FOUND OR cancelled;
END;
$function$;

REVOKE ALL ON FUNCTION public.pf_cancel_trainer_invite(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_cancel_trainer_invite(text) TO authenticated;
