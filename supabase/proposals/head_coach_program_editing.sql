-- Let the head coach (active organization owner) edit any library program in their organization.
-- Requested by the owner, Hamoon Hosseinpour, 2027-01-01. Program owner, number, validation and
-- revision checks are unchanged. Trainers still edit only their own programs. No rows are changed.
-- Predecessors: head_coach_program_oversight.sql and trainer_program_membership.sql.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.pf_list_trainer_programs()')
       AND prosecdef AND md5(prosrc)='5fc0e546912180034caed03169a0bf16')
    OR NOT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.pf_save_trainer_program(text,bigint,jsonb)')
       AND prosecdef AND md5(prosrc)='a4cbdd4f3485a65d526d426852436db0')
    OR to_regprocedure('private.pf_is_org_owner(uuid)') IS NULL OR to_regprocedure('private.pf_org_of_user(uuid)') IS NULL
    OR to_regprocedure('private.pf_can_edit_program(uuid)') IS NOT NULL
  THEN RAISE EXCEPTION 'Program editing predecessor differs; stop' USING ERRCODE='55000'; END IF;
END $guard$;
CREATE FUNCTION private.pf_can_edit_program(p_owner uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT coalesce(p_owner=auth.uid() OR (
    -- A NULL organization must never reach pf_is_org_owner, where it means "any".
    private.pf_org_of_user(p_owner) IS NOT NULL
    AND private.pf_is_org_owner(private.pf_org_of_user(p_owner))
  ),false)
$$;
REVOKE ALL ON FUNCTION private.pf_can_edit_program(uuid) FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.pf_list_trainer_programs() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'data',t.data || jsonb_build_object('id',t.id,'days',CASE WHEN jsonb_typeof(t.data->'days')='array' THEN t.data->'days' ELSE '[]'::jsonb END),'number',t.program_number,'revision',t.version,'ownerId',t.owner_id,
    'designer',CASE WHEN btrim(p.display_name) !~ '[@]' AND btrim(p.display_name) !~ '^[a-fA-F0-9-]{36}$'
      THEN nullif(btrim(p.display_name),'') END,'editable',private.pf_can_edit_program(t.owner_id)
  ) ORDER BY t.program_number DESC),'[]'::jsonb)
  FROM public.program_templates t LEFT JOIN public.profiles p ON p.id=t.owner_id
  WHERE private.pf_program_visible(t.owner_id,t.data)
    OR (coalesce(t.data#>>'{library,status}','ready')='draft'
      AND p.role='coach'
      AND private.pf_org_of_user(t.owner_id) IS NOT NULL
      AND private.pf_is_org_owner(private.pf_org_of_user(t.owner_id)))
$$;
CREATE OR REPLACE FUNCTION public.pf_save_trainer_program(p_id text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  target_org uuid;
  rev bigint;
  d jsonb := p_data->'library';
BEGIN
  IF NOT coalesce(private.basic_is_coach(),false) THEN
    RAISE EXCEPTION 'Authorized trainer required' USING ERRCODE='42501';
  END IF;
  -- Enroll an eligible verified trainer in the single organization. This is the
  -- same rule the first-client trigger and the Coach-access grant already apply:
  -- one organization only, caller is a coach, and the caller's verified email is
  -- on the private allowlist. Any other state fails closed.
  IF private.pf_org_of_user(auth.uid()) IS NULL THEN
    -- Resolve exactly one organization in one snapshot. Never select an
    -- arbitrary organization if provisioning races this first save.
    SELECT (array_agg(id))[1] INTO target_org FROM public.organizations HAVING count(*)=1;
    IF target_org IS NULL OR NOT EXISTS (
         SELECT FROM public.profiles p
         JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
         JOIN private.coach_allowlist l ON l.email=lower(u.email)
         WHERE p.id=auth.uid() AND p.role='coach'
       ) THEN
      RAISE EXCEPTION 'Authorized trainer required' USING ERRCODE='42501';
    END IF;
    INSERT INTO public.org_members(user_id,organization_id,org_role)
      VALUES (auth.uid(), target_org, 'trainer')
      ON CONFLICT (user_id) DO NOTHING;
    IF private.pf_org_of_user(auth.uid()) IS DISTINCT FROM target_org THEN
      RAISE EXCEPTION 'Authorized trainer required' USING ERRCODE='42501';
    END IF;
  END IF;
  IF p_id IS NULL OR length(p_id) NOT BETWEEN 1 AND 128 OR p_data->>'id' IS DISTINCT FROM p_id
    OR coalesce(length(btrim(p_data->>'name')),0) NOT BETWEEN 1 AND 160
    OR coalesce(d->>'status','') NOT IN ('draft','ready')
    OR coalesce(length(btrim(d->>'category')),0) NOT BETWEEN 1 AND 80 OR coalesce(length(d->>'goal'),0)>2000
    OR coalesce(d#>>'{duration,unit}','') NOT IN ('weeks','months')
    OR coalesce((d#>>'{duration,value}')::int,0) NOT BETWEEN 1 AND
      (CASE WHEN d#>>'{duration,unit}'='months' THEN 12 ELSE 52 END)
    OR coalesce((d->>'sessionsPerWeek')::int,0) NOT BETWEEN 1 AND 7
    OR jsonb_typeof(p_data->'days') IS DISTINCT FROM 'array'
    OR octet_length(p_data::text)>2000000 THEN
    RAISE EXCEPTION 'Invalid program details' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_data->'days') > 371 OR (d->>'status'='ready' AND jsonb_array_length(p_data->'days')=0)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x
      WHERE coalesce((x->>'offset')::int,-1) NOT BETWEEN 0 AND
          (CASE WHEN d#>>'{duration,unit}'='weeks' THEN (d#>>'{duration,value}')::int*7-1
                ELSE least(370,(d#>>'{duration,value}')::int*31-1) END)
        OR jsonb_typeof(x#>'{workout,blocks}') IS DISTINCT FROM 'array')
    OR (d->>'status'='ready' AND EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x
      WHERE x#>'{workout,blocks}'='[]'::jsonb))
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x GROUP BY (x->>'offset')::int HAVING count(*)>1)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x GROUP BY (x->>'offset')::int/7
      HAVING count(*)>(d->>'sessionsPerWeek')::int)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x CROSS JOIN LATERAL jsonb_array_elements(x#>'{workout,blocks}') b
      WHERE coalesce(b->>'id','')='' OR coalesce(b->>'name','')='' OR coalesce((b->>'sets')::int,-1) NOT BETWEEN 0 AND 100) THEN
    RAISE EXCEPTION 'Invalid schedule or prescriptions' USING ERRCODE='22023';
  END IF;
  IF p_version IS NULL THEN
    INSERT INTO public.program_templates(id,owner_id,data) VALUES(p_id,auth.uid(),p_data)
      ON CONFLICT (id) DO NOTHING RETURNING version INTO rev;
  ELSE
    UPDATE public.program_templates SET data=p_data WHERE id=p_id AND private.pf_can_edit_program(owner_id) AND version=p_version
      RETURNING version INTO rev;
  END IF;
  IF rev IS NULL THEN RAISE EXCEPTION 'Program changed or is unavailable. Reload programs.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;
REVOKE ALL ON FUNCTION public.pf_list_trainer_programs(),public.pf_save_trainer_program(text,bigint,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.pf_list_trainer_programs(),public.pf_save_trainer_program(text,bigint,jsonb) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
