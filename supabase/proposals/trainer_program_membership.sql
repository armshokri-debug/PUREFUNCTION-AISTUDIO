-- P0 program persistence: allow an eligible verified trainer to save programs.
--
-- Root cause (reproduced in supabase/qa/tests/trainer-program-save.cjs):
-- pf_save_trainer_program required private.pf_org_of_user(auth.uid()) to be
-- non-null, but the only enrollment path is the first-client trigger
-- (private.pf_set_client_organization) and the Coach-access grant. A verified,
-- allowlisted trainer who has not yet created a client therefore has no
-- org_members row: listing the library works (own rows are visible without an
-- organization), and every save is refused with SQLSTATE 42501, which the
-- browser reports as "Could not save the program. Review the schedule and
-- permissions."
--
-- The fix enrolls that trainer in the same single-organization installation
-- under the exact rule the existing first-client trigger and the Coach-access
-- grant already use, and only then continues. No policy, grant, table or
-- visibility rule changes; multi-organization installations and non-coaches
-- keep failing closed. The remainder of the function is byte-for-byte the
-- reviewed definition, so payload validation, revision handling and the
-- identity trigger behave exactly as before.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF to_regprocedure('public.pf_save_trainer_program(text,bigint,jsonb)') IS NULL
     OR to_regprocedure('private.pf_org_of_user(uuid)') IS NULL
     OR to_regclass('public.organizations') IS NULL OR to_regclass('public.org_members') IS NULL
     OR to_regclass('public.program_templates') IS NULL OR to_regclass('private.coach_allowlist') IS NULL
     OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.program_templates'::regclass
       AND attname='program_number' AND NOT attisdropped)
  THEN RAISE EXCEPTION 'Trainer program library is not installed' USING ERRCODE='55000'; END IF;
END $preflight$;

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
    UPDATE public.program_templates SET data=p_data WHERE id=p_id AND owner_id=auth.uid() AND version=p_version
      RETURNING version INTO rev;
  END IF;
  IF rev IS NULL THEN RAISE EXCEPTION 'Program changed or is unavailable. Reload programs.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;

REVOKE ALL ON FUNCTION public.pf_save_trainer_program(text,bigint,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.pf_save_trainer_program(text,bigint,jsonb) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
