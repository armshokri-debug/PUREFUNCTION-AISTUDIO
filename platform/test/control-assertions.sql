-- Run after control-plane.sql in a disposable database.
INSERT INTO auth.users(id,email,email_confirmed_at) VALUES
 ('30000000-0000-4000-8000-000000000001','operator@example.test',now()),
 ('30000000-0000-4000-8000-000000000002','outsider@example.test',now());
INSERT INTO pf_platform.operators(user_id) VALUES('30000000-0000-4000-8000-000000000001');

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','30000000-0000-4000-8000-000000000002',false);
DO $$
BEGIN
  BEGIN
    PERFORM public.pf_platform_snapshot();
    RAISE EXCEPTION 'non-operator read the organizations';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  BEGIN
    PERFORM public.pf_platform_create('unauthorized-org','Unauthorized','owner@example.test',
      '#229966','starter','2099-01-01T00:00:00Z');
    RAISE EXCEPTION 'non-operator registered an organization';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  BEGIN
    PERFORM public.pf_platform_update('30000000-0000-4000-8000-000000000002',1,'Unauthorized',
      '#229966','starter','active','2099-01-01T00:00:00Z');
    RAISE EXCEPTION 'non-operator changed a subscription';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;
  IF has_function_privilege(current_user, 'public.pf_platform_desired(text)', 'EXECUTE') OR
     has_function_privilege(current_user, 'public.pf_platform_record_applied(uuid,integer,integer,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'worker-only privileges granted to a browser';
  END IF;
END $$;

SELECT set_config('request.jwt.claim.sub','30000000-0000-4000-8000-000000000001',false);
DO $$
DECLARE expires_at timestamptz := '2099-01-01T00:00:00Z';
DECLARE org uuid;
BEGIN
  org := public.pf_platform_create('first-org','First organization','owner@example.test','#229966','starter',expires_at);
  IF public.pf_platform_create('first-org','First organization','OWNER@example.test','#229966','starter',expires_at)<>org THEN
    RAISE EXCEPTION 'onboarding retry did not reuse entry';
  END IF;
  PERFORM public.pf_platform_create('second-org','Second organization','owner@example.test','#5522dd','studio',expires_at);
  IF jsonb_array_length(public.pf_platform_snapshot()->'tenants')<>2 OR
    ((public.pf_platform_snapshot()->'tenants'->0) ? 'owner_email') THEN
    RAISE EXCEPTION 'operator listing incomplete or disclosed address';
  END IF;
  PERFORM public.pf_platform_update(org,1,'First organization','#229966','studio','active',expires_at);
  BEGIN
    PERFORM public.pf_platform_update(org,1,'Stale name','#112233','starter','past_due',expires_at);
    RAISE EXCEPTION 'stale operator update was accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
  END;
END $$;
RESET ROLE;

SET ROLE service_role;
DO $$
DECLARE state jsonb := public.pf_platform_desired('first-org');
BEGIN
  IF state->>'owner_email'<>'owner@example.test' OR state->>'revision'<>'2' THEN
    RAISE EXCEPTION 'worker desired state incomplete';
  END IF;
  PERFORM public.pf_platform_record_applied((state->>'id')::uuid,2,0,1);
  PERFORM public.pf_platform_record_applied((state->>'id')::uuid,2,0,1);
  BEGIN
    PERFORM public.pf_platform_record_applied((state->>'id')::uuid,1,0,0);
    RAISE EXCEPTION 'stale worker receipt was accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT count(*) FROM pf_platform.audit)<>4 THEN
    RAISE EXCEPTION 'unexpected onboarding audit count';
  END IF;
END $$;
