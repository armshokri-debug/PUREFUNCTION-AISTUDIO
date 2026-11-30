-- Reviewed proposal: refuse conflicting coach invitations; preserve user data, owner and ACL.
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DO $guard$
BEGIN
 IF md5(pg_get_functiondef('public.pf_manage_trainer(text,text,text)'::regprocedure)) <> '74879dda8c1d946b16b101f86664f58a'
 OR md5(pg_get_functiondef('public.pf_trainer_is_allowed(text)'::regprocedure)) NOT IN ('6e1f42d39843f96af491c3c18c1db3c3','a8dceb199df68303f302d70a6e91dac5') THEN
   RAISE EXCEPTION 'Coach invitation functions changed; review before applying';
 END IF;
END;
$guard$;
CREATE OR REPLACE FUNCTION public.pf_manage_trainer(p_action text,p_email text,p_client_id text DEFAULT NULL::text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $function$
DECLARE
 addr text:=lower(trim(p_email));
 alt text;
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
 SELECT public.pf_head_coach() AND EXISTS (
   SELECT 1 FROM aliases x JOIN private.coach_allowlist a ON a.email=x.addr
   WHERE NOT EXISTS (SELECT 1 FROM auth.users u WHERE lower(u.email) IN (x.addr,x.alt))
     AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE lower(c.email) IN (x.addr,x.alt))
     AND NOT EXISTS (SELECT 1 FROM private.coach_allowlist other WHERE other.email=x.alt AND x.alt<>x.addr)
 );
$function$;
