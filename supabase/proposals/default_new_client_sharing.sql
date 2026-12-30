-- REVIEW ONLY. Apply after the approved coach collaboration release and isolated restore/QA.
-- Starts with no defaults and does not modify existing client records or assignments.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF to_regprocedure('public.pf_set_client_coach_access(text,uuid,text,text)') IS NULL
    OR to_regprocedure('private.pf_is_org_owner(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Coach collaboration prerequisite not found' USING ERRCODE='55000';
  END IF;
END $preflight$;
CREATE TABLE private.pf_default_new_client_coaches (
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  coach_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  configured_by uuid NOT NULL,
  configured_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (organization_id,coach_id)
);
REVOKE ALL ON private.pf_default_new_client_coaches FROM PUBLIC, anon, authenticated;
ALTER TABLE private.pf_default_new_client_coaches ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION private.pf_default_sharing_org() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE org uuid;
BEGIN
  SELECT organization_id INTO org FROM public.org_members
   WHERE user_id=auth.uid() AND deactivated_at IS NULL AND org_role='owner';
  IF org IS NULL OR NOT private.pf_is_org_owner(org) THEN
    RAISE EXCEPTION 'Default access management unavailable' USING ERRCODE='42501';
  END IF;
  RETURN org;
END $$;

CREATE FUNCTION public.pf_list_default_new_client_coaches() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE org uuid := private.pf_default_sharing_org();
BEGIN
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.id,
    'label',coalesce(nullif(btrim(p.display_name),''),u.email),
    'enabled',d.coach_id IS NOT NULL) ORDER BY coalesce(nullif(btrim(p.display_name),''),u.email),p.id)
    FROM public.org_members m
    JOIN public.profiles p ON p.id=m.user_id AND p.role='coach'
    JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
    JOIN private.coach_allowlist l ON l.email=lower(u.email)
    LEFT JOIN private.pf_default_new_client_coaches d ON d.organization_id=org AND d.coach_id=p.id
    WHERE m.organization_id=org AND m.deactivated_at IS NULL AND m.org_role<>'owner'), '[]'::jsonb);
END $$;

CREATE FUNCTION public.pf_set_default_new_client_coaches(p_coaches uuid[],p_expected uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE org uuid := private.pf_default_sharing_org(); prior uuid[];
BEGIN
  PERFORM 1 FROM public.organizations WHERE id=org FOR UPDATE;
  IF NOT private.pf_is_org_owner(org) OR p_coaches IS NULL OR p_expected IS NULL OR
    cardinality(p_coaches)>100 OR array_position(p_coaches,NULL) IS NOT NULL OR
    cardinality(p_coaches)<>(SELECT count(DISTINCT id) FROM unnest(p_coaches) AS chosen(id)) OR
    EXISTS (SELECT FROM unnest(p_coaches) AS chosen(id) WHERE NOT EXISTS (
      SELECT FROM public.org_members m JOIN public.profiles p ON p.id=m.user_id AND p.role='coach'
      JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
      JOIN private.coach_allowlist l ON l.email=lower(u.email)
      WHERE m.user_id=chosen.id AND m.organization_id=org AND m.deactivated_at IS NULL AND m.org_role<>'owner'
    )) THEN RAISE EXCEPTION 'Default coach selection unavailable' USING ERRCODE='42501'; END IF;
  SELECT coalesce(array_agg((entry->>'id')::uuid ORDER BY (entry->>'id')::uuid),'{}'::uuid[])
    INTO prior FROM jsonb_array_elements(public.pf_list_default_new_client_coaches()) AS rows(entry)
    WHERE (entry->>'enabled')::boolean;
  IF prior IS DISTINCT FROM ARRAY(SELECT id FROM unnest(p_expected) AS chosen(id) ORDER BY id) THEN
    RAISE EXCEPTION 'Default sharing changed. Refresh first.' USING ERRCODE='40001';
  END IF;
  DELETE FROM private.pf_default_new_client_coaches WHERE organization_id=org;
  INSERT INTO private.pf_default_new_client_coaches(organization_id,coach_id,configured_by)
    SELECT org,id,auth.uid() FROM unnest(p_coaches) AS chosen(id);
  RETURN public.pf_list_default_new_client_coaches();
END $$;

CREATE FUNCTION private.pf_apply_default_new_client_sharing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.organization_id IS NULL THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.organizations WHERE id=NEW.organization_id FOR SHARE;
  INSERT INTO public.coach_client_assignments(coach_id,client_id,assignment_role)
    SELECT d.coach_id,NEW.id,'contributing'
    FROM private.pf_default_new_client_coaches d
    JOIN public.org_members m ON m.user_id=d.coach_id AND m.organization_id=d.organization_id
    JOIN public.profiles p ON p.id=d.coach_id AND p.role='coach'
    JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
    JOIN private.coach_allowlist l ON l.email=lower(u.email)
    WHERE d.organization_id=NEW.organization_id AND m.deactivated_at IS NULL
      AND m.org_role<>'owner' AND d.coach_id IS DISTINCT FROM NEW.coach_id
    ON CONFLICT (coach_id,client_id) DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER pf_default_new_client_sharing AFTER INSERT ON public.clients
  FOR EACH ROW EXECUTE FUNCTION private.pf_apply_default_new_client_sharing();
REVOKE ALL ON FUNCTION private.pf_default_sharing_org(), private.pf_apply_default_new_client_sharing(),
 public.pf_list_default_new_client_coaches(),public.pf_set_default_new_client_coaches(uuid[],uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pf_list_default_new_client_coaches(),
 public.pf_set_default_new_client_coaches(uuid[],uuid[]) TO authenticated;
COMMIT;
