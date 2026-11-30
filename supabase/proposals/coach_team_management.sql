-- Reviewed production baseline. No live rows are changed by installation.
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $guard$ BEGIN
 IF md5(pg_get_functiondef('private.basic_owner_immutable()'::regprocedure)) <> '27f26a9b8c683e958c06f55be8efe965'
 OR md5(pg_get_functiondef('private.has_profile()'::regprocedure)) <> 'ff0482f0589d567c356ce0143172cac8'
 OR md5(pg_get_functiondef('public.pf_head_coach()'::regprocedure)) <> 'dbb3c779f932a38949a4d141405bb961'
 OR md5(pg_get_functiondef('public.pf_deletion_lease_acquire(text,uuid,uuid)'::regprocedure)) <> '4cb61be3f5f2ab729096214468b8cae4'
 OR md5(pg_get_functiondef('public.pf_list_trainers_v2()'::regprocedure)) <> '65695e08af75a4ae88559bbf6f95f5b1'
 THEN RAISE EXCEPTION 'Team management baseline drifted'; END IF;
END $guard$;

ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check;
ALTER TABLE public.profiles ADD CONSTRAINT profiles_role_check CHECK (role IN ('coach','client','archived_coach','removed_coach'));

CREATE TABLE private.coach_team_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 actor_id uuid NOT NULL,
 action text NOT NULL,
 subject_id uuid NOT NULL,
 client_id text,
 previous_owner_id uuid,
 created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.coach_team_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.coach_team_audit FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.has_profile()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=auth.uid() AND p.role IN ('coach','client'));
$f$;

-- Only a verified active coach is a valid destination. Never authorize from UI metadata.
CREATE FUNCTION private.pf_active_team_coach(uid uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
 SELECT EXISTS(SELECT 1 FROM public.profiles p JOIN auth.users u ON u.id=p.id
 JOIN private.coach_allowlist a ON a.email=lower(u.email)
 WHERE p.id=uid AND p.role='coach' AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous);
$f$;
REVOKE ALL ON FUNCTION private.pf_active_team_coach(uuid) FROM PUBLIC, anon, authenticated;

-- This invoker trigger retains immutable ownership for every direct API caller.
-- Only the postgres-owned checked head RPC (or trusted maintenance) can transfer it.
CREATE OR REPLACE FUNCTION private.basic_owner_immutable()
RETURNS trigger LANGUAGE plpgsql SET search_path TO ''
AS $f$
BEGIN
 IF new.coach_id IS DISTINCT FROM old.coach_id THEN
  IF current_user <> 'postgres' OR NOT public.pf_head_coach()
   OR NOT private.pf_active_team_coach(new.coach_id)
   OR new.id IS DISTINCT FROM old.id OR new.email IS DISTINCT FROM old.email OR new.data IS DISTINCT FROM old.data
  THEN RAISE EXCEPTION 'Client owner is immutable except through head coach transfer' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN new;
END;
$f$;

-- Serialize the deletion lease with ownership transfers. An old coach must not
-- reserve a deletion lease after ownership changed; unfinished jobs block transfer.
CREATE OR REPLACE FUNCTION public.pf_deletion_lease_acquire(p_client_id text,p_coach_id uuid,p_lease_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE v_lease uuid;
BEGIN
 PERFORM 1 FROM public.clients WHERE id=p_client_id FOR UPDATE;
 IF NOT EXISTS(SELECT 1 FROM public.profiles p WHERE p.id=p_coach_id AND p.role='coach')
 OR NOT (
  EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.client_id=p_client_id AND j.coach_id=p_coach_id)
  OR (NOT EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.client_id=p_client_id)
      AND EXISTS(SELECT 1 FROM public.clients c WHERE c.id=p_client_id AND c.coach_id=p_coach_id))
 ) THEN RETURN 'forbidden'; END IF;
 INSERT INTO private.client_deletion_leases AS l(client_id,lease_id,expires_at)
 VALUES(p_client_id,p_lease_id,pg_catalog.clock_timestamp()+interval '15 minutes')
 ON CONFLICT(client_id) DO UPDATE SET lease_id=excluded.lease_id,expires_at=excluded.expires_at
 WHERE l.expires_at<=pg_catalog.clock_timestamp()
 RETURNING lease_id INTO v_lease;
 IF v_lease IS NULL THEN RETURN 'busy'; END IF;
 RETURN 'acquired';
END;
$f$;

CREATE FUNCTION public.pf_transfer_team_client(p_client_id text,p_expected_coach_id uuid,p_new_coach_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE current_owner uuid;
BEGIN
 IF NOT public.pf_head_coach() OR NOT private.basic_is_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 IF p_expected_coach_id IS NULL OR p_new_coach_id IS NULL OR p_expected_coach_id=p_new_coach_id THEN RAISE EXCEPTION 'Choose a different active coach' USING ERRCODE='22023'; END IF;
 -- Same lock order as archive: team lifecycle then client, then deletion lease.
 PERFORM pg_advisory_xact_lock(hashtextextended('pf:team-lifecycle',0));
 SELECT coach_id INTO current_owner FROM public.clients WHERE id=p_client_id FOR UPDATE;
 IF NOT FOUND OR current_owner IS DISTINCT FROM p_expected_coach_id THEN RAISE EXCEPTION 'Client assignment changed; refresh first' USING ERRCODE='PT409'; END IF;
 IF NOT private.pf_active_team_coach(p_new_coach_id) THEN RAISE EXCEPTION 'Destination coach is not active' USING ERRCODE='PT409'; END IF;
 IF EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.client_id=p_client_id)
 OR EXISTS(SELECT 1 FROM private.client_deletion_leases l WHERE l.client_id=p_client_id AND l.expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'Client has a deletion operation; resolve it before transfer' USING ERRCODE='PT409';
 END IF;
 UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;
 DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id;
 INSERT INTO public.coach_client_assignments(coach_id,client_id) VALUES(p_new_coach_id,p_client_id);
 INSERT INTO private.coach_team_audit(actor_id,action,subject_id,client_id,previous_owner_id) VALUES(auth.uid(),'transfer_client',p_new_coach_id,p_client_id,current_owner);
 RETURN true;
END;
$f$;

CREATE FUNCTION public.pf_manage_team_coach(p_coach_id uuid,p_action text,p_display_name text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO ''
AS $f$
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
  IF target_role NOT IN ('archived_coach','removed_coach') OR NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p_coach_id AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous)
   OR EXISTS(SELECT 1 FROM public.clients c WHERE lower(c.email)=addr)
   OR EXISTS(SELECT 1 FROM private.coach_allowlist a WHERE a.email=private.pf_coach_mail_alias(addr) AND a.email<>addr)
  THEN RAISE EXCEPTION 'Coach cannot be restored; review account conflict' USING ERRCODE='PT409'; END IF;
  INSERT INTO private.coach_allowlist(email) VALUES(addr) ON CONFLICT DO NOTHING;
  UPDATE public.profiles SET role='coach' WHERE id=p_coach_id;
 ELSE RAISE EXCEPTION 'Unknown team action' USING ERRCODE='22023'; END IF;
 INSERT INTO private.coach_team_audit(actor_id,action,subject_id) VALUES(auth.uid(),p_action,p_coach_id);
 RETURN true;
END;
$f$;

-- Scoped administrative directory, not broad access to other coaches' client records.
CREATE FUNCTION public.pf_coach_team_directory()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO ''
AS $f$
DECLARE result jsonb;
BEGIN
 IF NOT public.pf_head_coach() OR NOT private.basic_is_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.is_head DESC,r.display_name,r.email),'[]'::jsonb) INTO result
 FROM (
 SELECT x.email,x.coach_id,x.display_name,x.verified,x.existing_invitation,
  coalesce(p.role,'pending') AS team_role,
  EXISTS(SELECT 1 FROM private.settings s WHERE s.key='coach_email' AND lower(s.value)=x.email) AS is_head,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'name',coalesce(nullif(c.data->>'name',''),c.id)) ORDER BY c.data->>'name',c.id)
    FROM public.clients c WHERE c.coach_id=x.coach_id),'[]'::jsonb) AS clients,
  coalesce((SELECT jsonb_agg(jsonb_build_object('id',t.id,'name',t.data->>'name','scope',t.data->>'scope','day_count',CASE WHEN jsonb_typeof(t.data->'days')='array' THEN jsonb_array_length(t.data->'days') ELSE 0 END) ORDER BY t.created_at DESC,t.id)
    FROM public.program_templates t WHERE t.owner_id=x.coach_id),'[]'::jsonb) AS templates
 FROM (
 SELECT * FROM public.pf_list_trainers_v2()
 UNION ALL
 SELECT lower(u.email),p.id,p.display_name,u.email_confirmed_at IS NOT NULL,false
 FROM public.profiles p JOIN auth.users u ON u.id=p.id
 WHERE p.role IN ('archived_coach','removed_coach')
 AND NOT EXISTS(SELECT 1 FROM public.pf_list_trainers_v2() v WHERE v.email=lower(u.email))
 ) x LEFT JOIN public.profiles p ON p.id=x.coach_id
 ) r;
 RETURN result;
END;
$f$;

REVOKE ALL ON FUNCTION public.pf_transfer_team_client(text,uuid,uuid),public.pf_manage_team_coach(uuid,text,text),public.pf_coach_team_directory() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_transfer_team_client(text,uuid,uuid),public.pf_manage_team_coach(uuid,text,text),public.pf_coach_team_directory() TO authenticated;
