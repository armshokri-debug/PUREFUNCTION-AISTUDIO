-- Dedicated PostgreSQL database for one organization, after installing the reviewed b7dd340 backend.
BEGIN;
SET LOCAL lock_timeout='5s';

CREATE TABLE private.pf_tenant_entitlement (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  tenant_id uuid NOT NULL UNIQUE,
  organization_id uuid NOT NULL UNIQUE REFERENCES public.organizations(id) ON DELETE RESTRICT,
  revision integer NOT NULL CHECK (revision>0),
  name text NOT NULL CHECK (btrim(name) = name AND char_length(name) BETWEEN 1 AND 100),
  accent text NOT NULL CHECK (accent ~ '^#[0-9a-f]{6}$'),
  subscription text NOT NULL CHECK (subscription IN ('trial','active','past_due','canceled')),
  term_end timestamptz NOT NULL CHECK (isfinite(term_end)),
  max_clients integer NOT NULL CHECK(max_clients BETWEEN 1 AND 100000),
  max_coaches integer NOT NULL CHECK(max_coaches BETWEEN 1 AND 10000),
  clients_used integer NOT NULL DEFAULT 0 CHECK(clients_used>=0),
  coaches_used integer NOT NULL DEFAULT 0 CHECK(coaches_used>=0)
);
ALTER TABLE private.pf_tenant_entitlement ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.pf_tenant_entitlement FROM PUBLIC, anon, authenticated, service_role;

-- Every unknown application table with rows blocks a clean start. Bundled libraries
-- are versioned source files, while rows in exercises and program_templates are edits.
CREATE FUNCTION private.pf_assert_clean_tenant() RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE relation record;
DECLARE populated boolean;
BEGIN
  IF EXISTS(SELECT 1 FROM auth.users) OR EXISTS(SELECT 1 FROM storage.objects) THEN
    RAISE EXCEPTION 'target has Auth accounts or Storage objects' USING ERRCODE='55000';
  END IF;
  IF EXISTS(SELECT 1 FROM private.settings) THEN
    RAISE EXCEPTION 'target contains inherited application settings' USING ERRCODE='55000';
  END IF;
  FOR relation IN SELECT n.nspname, c.relname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','private') AND c.relkind IN ('r','p')
      AND (n.nspname,c.relname) NOT IN (
        ('public','organizations'),('private','settings'),('private','pf_tenant_entitlement'))
    ORDER BY n.nspname,c.relname
  LOOP
    EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE',relation.nspname,relation.relname);
    EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I)',relation.nspname,relation.relname) INTO populated;
    IF populated THEN
      RAISE EXCEPTION 'target has rows in %.%',relation.nspname,relation.relname USING ERRCODE='55000';
    END IF;
  END LOOP;
END $$;

CREATE FUNCTION public.pf_tenant_apply(p_tenant uuid,p_revision integer,p_name text,p_accent text,p_owner_email text,
  p_subscription text,p_term_end timestamptz,p_max_clients integer,p_max_coaches integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE e private.pf_tenant_entitlement;
DECLARE org uuid;
DECLARE email text := lower(btrim(p_owner_email));
BEGIN
  IF p_tenant IS NULL OR p_revision IS NULL OR email IS NULL OR char_length(email)>254 OR
     email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' THEN
    RAISE EXCEPTION 'invalid organization identity or owner address' USING ERRCODE='22023';
  END IF;

  -- Serialize revisions and initial provisioning per database. Ordinary profile
  -- and client writes serialize on the same entitlement row once established.
  PERFORM pg_advisory_xact_lock(hashtextextended('pf:tenant-provision',0));
  SELECT * INTO e FROM private.pf_tenant_entitlement WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    LOCK TABLE auth.users, storage.objects, public.organizations, private.settings IN SHARE ROW EXCLUSIVE MODE;
    PERFORM private.pf_assert_clean_tenant();
    IF (SELECT count(*) FROM public.organizations)>1 THEN
      RAISE EXCEPTION 'target is not a dedicated organization' USING ERRCODE='55000';
    END IF;
    SELECT id INTO org FROM public.organizations;
    IF org IS NULL THEN
      INSERT INTO public.organizations(name) VALUES(p_name) RETURNING id INTO org;
    ELSE
      -- Reuse the empty organization created by the verified Phase 1 migration.
      UPDATE public.organizations SET name=p_name WHERE id=org;
    END IF;
    INSERT INTO private.settings(key,value)
      VALUES ('coach_email',email),('org_name',p_name),('referral_credit','0');
    INSERT INTO private.coach_allowlist(email) VALUES(email);
    INSERT INTO private.pf_tenant_entitlement(tenant_id,organization_id,revision,name,accent,
      subscription,term_end,max_clients,max_coaches)
      VALUES(p_tenant,org,p_revision,p_name,p_accent,p_subscription,p_term_end,p_max_clients,p_max_coaches)
      RETURNING * INTO e;
  ELSE
    IF e.tenant_id IS DISTINCT FROM p_tenant OR p_revision<e.revision OR email IS DISTINCT FROM
      (SELECT value FROM private.settings WHERE key='coach_email') THEN
      RAISE EXCEPTION 'wrong tenant, wrong owner address or obsolete revision' USING ERRCODE='PT409';
    END IF;
    IF p_revision=e.revision THEN
      IF (e.name,e.accent,e.subscription,e.term_end,e.max_clients,e.max_coaches) IS DISTINCT FROM
         (p_name,p_accent,p_subscription,p_term_end,p_max_clients,p_max_coaches) THEN
        RAISE EXCEPTION 'conflicting settings at the same revision' USING ERRCODE='PT409';
      END IF;
    ELSE
      UPDATE public.organizations SET name=p_name WHERE id=e.organization_id;
      UPDATE private.settings SET value=p_name WHERE key='org_name';
      UPDATE private.pf_tenant_entitlement
        SET revision=p_revision,name=p_name,accent=p_accent,subscription=p_subscription,term_end=p_term_end,
          max_clients=p_max_clients,max_coaches=p_max_coaches
        WHERE singleton RETURNING * INTO e;
    END IF;
  END IF;
  RETURN jsonb_build_object('id',e.tenant_id,'revision',e.revision,'clients_used',e.clients_used,'coaches_used',e.coaches_used);
END $$;

CREATE FUNCTION public.pf_tenant_brand() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT jsonb_build_object('id',tenant_id,'name',name,'accent',accent)
  FROM private.pf_tenant_entitlement WHERE singleton;
$$;

CREATE FUNCTION private.pf_tenant_check_org() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM private.pf_tenant_entitlement) THEN
    RAISE EXCEPTION 'dedicated tenant cannot add an organization' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pf_tenant_organization AFTER INSERT ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION private.pf_tenant_check_org();

CREATE FUNCTION private.pf_tenant_account_usage() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE e private.pf_tenant_entitlement;
DECLARE old_active integer := 0;
DECLARE new_active integer := 0;
DECLARE delta integer;
DECLARE org uuid;
DECLARE is_client boolean := TG_TABLE_NAME='clients';
BEGIN
  IF TG_OP='UPDATE' AND NOT is_client THEN
    IF (NEW.role='coach') = (OLD.role='coach') THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO e FROM private.pf_tenant_entitlement WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'dedicated tenant entitlement has not been configured' USING ERRCODE='55000';
  END IF;

  IF is_client THEN
    IF TG_OP='DELETE' THEN org := OLD.organization_id; ELSE org := NEW.organization_id; END IF;
    IF org IS DISTINCT FROM e.organization_id THEN
      RAISE EXCEPTION 'wrong organization for the dedicated database' USING ERRCODE='42501';
    END IF;
    IF TG_OP<>'INSERT' THEN old_active:=1; END IF;
    IF TG_OP<>'DELETE' THEN new_active:=1; END IF;
  ELSE
    IF TG_OP<>'INSERT' AND OLD.role='coach' THEN old_active:=1; END IF;
    IF TG_OP<>'DELETE' AND NEW.role='coach' THEN new_active:=1; END IF;
  END IF;
  delta:=new_active-old_active;
  IF delta=0 THEN RETURN NULL; END IF;
  IF delta>0 AND (e.subscription NOT IN ('trial','active') OR e.term_end<=clock_timestamp()) THEN
    RAISE EXCEPTION 'subscription does not permit adding capacity' USING ERRCODE='PT402';
  END IF;
  IF is_client THEN
    IF delta>0 AND e.clients_used>=e.max_clients THEN RAISE EXCEPTION 'client limit reached' USING ERRCODE='PT402'; END IF;
    UPDATE private.pf_tenant_entitlement SET clients_used=clients_used+delta WHERE singleton;
  ELSE
    IF delta>0 AND e.coaches_used>=e.max_coaches THEN RAISE EXCEPTION 'coach limit reached' USING ERRCODE='PT402'; END IF;
    UPDATE private.pf_tenant_entitlement SET coaches_used=coaches_used+delta WHERE singleton;
    IF delta>0 THEN
      INSERT INTO public.org_members(user_id,organization_id,org_role)
      VALUES(NEW.id,e.organization_id,CASE WHEN private.pf_head_coach_email(NEW.id) THEN 'owner' ELSE 'trainer' END)
      ON CONFLICT (user_id) DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER pf_tenant_clients AFTER INSERT OR DELETE OR UPDATE OF organization_id ON public.clients
  FOR EACH ROW EXECUTE FUNCTION private.pf_tenant_account_usage();
CREATE TRIGGER pf_tenant_coaches AFTER INSERT OR DELETE OR UPDATE OF role ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION private.pf_tenant_account_usage();

REVOKE ALL ON FUNCTION private.pf_assert_clean_tenant(),private.pf_tenant_check_org(),private.pf_tenant_account_usage(),
  public.pf_tenant_apply(uuid,integer,text,text,text,text,timestamptz,integer,integer),
  public.pf_tenant_brand() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pf_tenant_apply(uuid,integer,text,text,text,text,timestamptz,integer,integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.pf_tenant_brand() TO anon, authenticated;
COMMIT;
