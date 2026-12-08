-- Run in a dedicated psql session after the approved Phase 1 organization
-- migration. Supply a trusted pending control-plane revision and exact IDs.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $lock$ BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('pf:tenant-provision',0));
END $lock$;

-- Prevent roster/identity changes until the initial counters and quota
-- triggers are both committed. Existing readers can continue.
LOCK TABLE auth.users, public.profiles, public.organizations, private.settings,
  public.org_members, public.clients IN SHARE ROW EXCLUSIVE MODE;

SELECT to_regclass('private.pf_tenant_entitlement') IS NOT NULL AS tenant_plane_present \gset
\if :tenant_plane_present
\else
  \ir tenant-plane-core.sql
\endif

CREATE FUNCTION pg_temp.pf_adopt_existing_tenant(
  p_tenant uuid, p_organization uuid, p_owner uuid, p_revision integer, p_name text,
  p_accent text, p_owner_email text, p_subscription text, p_term_end timestamptz,
  p_max_clients integer, p_max_coaches integer
) RETURNS jsonb LANGUAGE plpgsql SET search_path = '' AS $adopt$
DECLARE
  normalized_owner_email text := lower(btrim(p_owner_email));
  existing private.pf_tenant_entitlement;
  client_count bigint;
  coach_count bigint;
BEGIN
  IF p_tenant IS NULL OR p_organization IS NULL OR p_owner IS NULL OR coalesce(p_revision,0) < 1
      OR normalized_owner_email IS NULL OR char_length(normalized_owner_email)>254
      OR normalized_owner_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
  THEN RAISE EXCEPTION 'invalid adoption identity' USING ERRCODE='22023'; END IF;

  IF (SELECT count(*) FROM public.organizations) <> 1
      OR NOT EXISTS (SELECT FROM public.organizations WHERE id=p_organization AND name=p_name)
      OR EXISTS (SELECT FROM public.clients WHERE organization_id IS DISTINCT FROM p_organization)
      OR EXISTS (SELECT FROM public.org_members WHERE organization_id IS DISTINCT FROM p_organization)
      OR (SELECT count(*) FROM public.org_members WHERE org_role='owner' AND deactivated_at IS NULL) <> 1
      OR NOT EXISTS (
        SELECT FROM auth.users u
        JOIN public.profiles p ON p.id=u.id
        JOIN public.org_members m ON m.user_id=u.id
        JOIN private.settings s ON s.key='coach_email' AND lower(s.value)=normalized_owner_email
        WHERE u.id=p_owner AND lower(u.email)=normalized_owner_email AND u.email_confirmed_at IS NOT NULL
          AND NOT u.is_anonymous AND p.role='coach'
          AND m.organization_id=p_organization AND m.org_role='owner' AND m.deactivated_at IS NULL
      )
  THEN RAISE EXCEPTION 'existing organization or verified head coach does not match' USING ERRCODE='55000'; END IF;

  IF (SELECT count(*) FROM pg_trigger
      WHERE NOT tgisinternal AND tgenabled IN ('O','A')
        AND tgfoid='private.pf_tenant_account_usage()'::regprocedure
        AND (tgrelid,tgname) IN (('public.clients'::regclass,'pf_tenant_clients'),
                                 ('public.profiles'::regclass,'pf_tenant_coaches'))) <> 2
  THEN RAISE EXCEPTION 'tenant quota triggers are absent or disabled' USING ERRCODE='55000'; END IF;

  SELECT * INTO existing FROM private.pf_tenant_entitlement WHERE singleton FOR UPDATE;
  IF FOUND THEN
    IF (existing.tenant_id,existing.organization_id,existing.revision,existing.name,existing.accent,
        existing.subscription,existing.term_end,existing.max_clients,existing.max_coaches)
      IS DISTINCT FROM
       (p_tenant,p_organization,p_revision,p_name,p_accent,p_subscription,p_term_end,p_max_clients,p_max_coaches)
    THEN RAISE EXCEPTION 'conflicting tenant binding or revision' USING ERRCODE='PT409'; END IF;
  ELSE
    -- Match the steady-state quota triggers: every client row, and every
    -- profile whose role is exactly coach (including non-owner coaches).
    SELECT count(*) INTO client_count FROM public.clients;
    SELECT count(*) INTO coach_count FROM public.profiles WHERE role='coach';
    IF client_count > p_max_clients OR coach_count > p_max_coaches
    THEN RAISE EXCEPTION 'registered plan is below existing usage' USING ERRCODE='PT402'; END IF;

    INSERT INTO private.pf_tenant_entitlement(tenant_id,organization_id,revision,name,accent,
      subscription,term_end,max_clients,max_coaches,clients_used,coaches_used)
    VALUES(p_tenant,p_organization,p_revision,p_name,p_accent,p_subscription,p_term_end,
      p_max_clients,p_max_coaches,client_count,coach_count)
    RETURNING * INTO existing;
  END IF;
  RETURN jsonb_build_object('id',existing.tenant_id,'revision',existing.revision,
    'clients_used',existing.clients_used,'coaches_used',existing.coaches_used);
END $adopt$;

SELECT pg_temp.pf_adopt_existing_tenant(
  :'tenant_id'::uuid, :'organization_id'::uuid, :'owner_id'::uuid, :'revision'::integer,
  :'name', :'accent', :'owner_email', :'subscription', :'term_end'::timestamptz,
  :'max_clients'::integer, :'max_coaches'::integer
) AS adoption_receipt \gset
DROP FUNCTION pg_temp.pf_adopt_existing_tenant(uuid,uuid,uuid,integer,text,text,text,text,timestamptz,integer,integer);
\if :{?pf_rehearsal_rollback}
  ROLLBACK;
  \echo ROLLED_BACK
\else
COMMIT;
\echo :adoption_receipt
\endif
