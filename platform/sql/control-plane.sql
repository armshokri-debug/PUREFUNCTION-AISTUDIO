-- Dedicated platform database. Apply only to an empty control plane with Supabase Auth.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE SCHEMA pf_platform;
REVOKE ALL ON SCHEMA pf_platform FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE pf_platform.operators (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE TABLE pf_platform.plans (
  code text PRIMARY KEY,
  max_clients integer NOT NULL CHECK (max_clients BETWEEN 1 AND 100000),
  max_coaches integer NOT NULL CHECK (max_coaches BETWEEN 1 AND 10000)
);
INSERT INTO pf_platform.plans VALUES ('starter', 25, 2), ('studio', 250, 12);
CREATE TABLE pf_platform.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
  name text NOT NULL CHECK (btrim(name) = name AND char_length(name) BETWEEN 1 AND 100),
  owner_email text NOT NULL CHECK (char_length(owner_email) <= 254
    AND owner_email = lower(owner_email) AND owner_email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
  accent text NOT NULL CHECK (accent ~ '^#[0-9A-Fa-f]{6}$'),
  plan text NOT NULL REFERENCES pf_platform.plans(code),
  subscription text NOT NULL CHECK (subscription IN ('trial','active','past_due','canceled')),
  term_end timestamptz NOT NULL CHECK (isfinite(term_end)),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  applied_revision integer CHECK (applied_revision BETWEEN 1 AND revision),
  clients_used integer CHECK (clients_used >= 0),
  coaches_used integer CHECK (coaches_used >= 0),
  applied_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE pf_platform.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES pf_platform.tenants(id),
  operator_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('onboard','change','applied')),
  revision integer NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE pf_platform.operators ENABLE ROW LEVEL SECURITY;
ALTER TABLE pf_platform.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE pf_platform.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE pf_platform.audit ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION pf_platform.require_operator() RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM pf_platform.operators o JOIN auth.users u ON u.id=o.user_id
    WHERE o.user_id = auth.uid() AND u.email_confirmed_at IS NOT NULL AND NOT u.is_anonymous
  ) THEN
    RAISE EXCEPTION 'platform operator required' USING ERRCODE='42501';
  END IF;
END $$;

CREATE VIEW pf_platform.tenant_state AS
SELECT t.id, t.slug, t.name, t.accent, t.plan, t.subscription, t.term_end, t.revision,
  t.applied_revision, t.clients_used, t.coaches_used, t.applied_at, t.created_at, p.max_clients, p.max_coaches,
  CASE WHEN t.applied_revision = t.revision THEN 'applied' ELSE 'pending' END AS provisioning
FROM pf_platform.tenants t JOIN pf_platform.plans p ON p.code=t.plan;

CREATE FUNCTION public.pf_platform_snapshot() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM pf_platform.require_operator();
  RETURN pg_catalog.jsonb_build_object(
    'tenants', (SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.slug),'[]'::jsonb) FROM pf_platform.tenant_state t),
    'plans', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.code),'[]'::jsonb) FROM pf_platform.plans p));
END $$;

CREATE FUNCTION public.pf_platform_create(p_slug text,p_name text,p_owner_email text,p_accent text,p_plan text,p_term_end timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE new_id uuid;
BEGIN
  PERFORM pf_platform.require_operator();
  IF p_term_end IS NULL OR p_term_end <= statement_timestamp() THEN
    RAISE EXCEPTION 'onboarding requires a future trial end date' USING ERRCODE='22023';
  END IF;
  INSERT INTO pf_platform.tenants(slug,name,owner_email,accent,plan,subscription,term_end)
    VALUES(p_slug,btrim(p_name),lower(btrim(p_owner_email)),lower(p_accent),p_plan,'trial',p_term_end)
    ON CONFLICT (slug) DO NOTHING RETURNING id INTO new_id;
  IF new_id IS NOT NULL THEN
    INSERT INTO pf_platform.audit(tenant_id,operator_id,action,revision)
      VALUES(new_id,auth.uid(),'onboard',1);
  ELSE
    SELECT id INTO new_id FROM pf_platform.tenants WHERE slug=p_slug AND revision=1
      AND (name,owner_email,accent,plan,term_end) =
          (btrim(p_name),lower(btrim(p_owner_email)),lower(p_accent),p_plan,p_term_end);
    IF NOT FOUND THEN RAISE EXCEPTION 'organization slug already registered' USING ERRCODE='PT409'; END IF;
  END IF;
  RETURN new_id;
END $$;

CREATE FUNCTION public.pf_platform_update(p_id uuid,p_revision integer,p_name text,p_accent text,
 p_plan text,p_subscription text,p_term_end timestamptz) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE next_revision integer;
BEGIN
  PERFORM pf_platform.require_operator();
  UPDATE pf_platform.tenants
    SET name=btrim(p_name),accent=lower(p_accent),plan=p_plan,subscription=p_subscription,term_end=p_term_end,
        revision=revision+1
    WHERE id=p_id AND revision=p_revision RETURNING revision INTO next_revision;
  IF next_revision IS NULL THEN
    RAISE EXCEPTION 'tenant revision changed or tenant missing; reload' USING ERRCODE='PT409';
  END IF;
  INSERT INTO pf_platform.audit(tenant_id,operator_id,action,revision)
    VALUES(p_id,auth.uid(),'change',next_revision);
  RETURN next_revision;
END $$;

-- Only the trusted provisioner records applied revisions. A browser cannot confirm its own change.
CREATE FUNCTION public.pf_platform_record_applied(p_id uuid,p_revision integer,p_clients integer,p_coaches integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE prior integer;
BEGIN
  SELECT applied_revision INTO prior FROM pf_platform.tenants
    WHERE id=p_id AND revision=p_revision FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant revision changed or tenant missing; reload' USING ERRCODE='PT409';
  END IF;
  UPDATE pf_platform.tenants SET applied_revision=p_revision,clients_used=p_clients,
    coaches_used=p_coaches,applied_at=clock_timestamp() WHERE id=p_id;
  IF prior IS DISTINCT FROM p_revision THEN
    INSERT INTO pf_platform.audit(tenant_id,action,revision) VALUES(p_id,'applied',p_revision);
  END IF;
END $$;

-- Owner email is delivered only to the trusted provisioning process.
CREATE FUNCTION public.pf_platform_desired(p_slug text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT to_jsonb(s) || jsonb_build_object('owner_email',t.owner_email)
  FROM pf_platform.tenant_state s JOIN pf_platform.tenants t USING(id)
  WHERE s.slug=p_slug;
$$;

REVOKE ALL ON FUNCTION public.pf_platform_desired(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pf_platform_desired(text) TO service_role;
REVOKE ALL ON FUNCTION pf_platform.require_operator() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.pf_platform_snapshot(),public.pf_platform_create(text,text,text,text,text,timestamptz),
  public.pf_platform_update(uuid,integer,text,text,text,text,timestamptz),
  public.pf_platform_record_applied(uuid,integer,integer,integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pf_platform_snapshot(),public.pf_platform_create(text,text,text,text,text,timestamptz),
  public.pf_platform_update(uuid,integer,text,text,text,text,timestamptz) TO authenticated;
GRANT EXECUTE ON FUNCTION public.pf_platform_record_applied(uuid,integer,integer,integer) TO service_role;
COMMIT;
