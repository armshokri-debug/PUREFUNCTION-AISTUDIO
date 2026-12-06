-- Disposable tenant only. Simulates the verified schema's Auth hook and actual SQL role boundaries.
DO $$
DECLARE result jsonb;
DECLARE tenant uuid := current_setting('pf.test_tenant_id')::uuid;
DECLARE owner_id uuid := '20000000-0000-4000-8000-000000000001';
DECLARE coach_id uuid := '20000000-0000-4000-8000-000000000002';
DECLARE extra_id uuid := '20000000-0000-4000-8000-000000000003';
DECLARE expires_at timestamptz := '2099-01-01T00:00:00Z';
DECLARE organization uuid;
BEGIN
  INSERT INTO storage.objects(bucket_id,name) VALUES ('client-videos','legacy-sentinel');
  BEGIN
    PERFORM public.pf_tenant_apply(tenant,1,'First organization','#229966','owner@example.test','trial',expires_at,1,2);
    RAISE EXCEPTION 'unclean target unexpectedly accepted';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE name='legacy-sentinel') THEN
    RAISE EXCEPTION 'unclean target was changed';
  END IF;
  DELETE FROM storage.objects WHERE name='legacy-sentinel';

  result := public.pf_tenant_apply(tenant,1,'First organization','#229966','owner@example.test','trial',expires_at,1,2);
  IF result <> jsonb_build_object('id',tenant,'revision',1,'coaches_used',0,'clients_used',0) THEN
    RAISE EXCEPTION 'unexpected initial receipt';
  END IF;
  IF public.pf_tenant_apply(tenant,1,'First organization','#229966','owner@example.test','trial',expires_at,1,2) <> result THEN
    RAISE EXCEPTION 'retry changed a receipt';
  END IF;
  IF (SELECT count(*) FROM public.organizations)<>1 OR EXISTS(SELECT 1 FROM auth.users) THEN
    RAISE EXCEPTION 'tenant was not empty at onboarding';
  END IF;
  SELECT id INTO organization FROM public.organizations;

  INSERT INTO auth.users(id,email,email_confirmed_at) VALUES (owner_id,'owner@example.test',now());
  IF NOT EXISTS(SELECT 1 FROM public.org_members WHERE user_id=owner_id AND org_role='owner'
      AND organization_id=organization) THEN
    RAISE EXCEPTION 'owner must use verified baseline signup and receive membership';
  END IF;
  INSERT INTO auth.users(id,email,email_confirmed_at) VALUES
    (coach_id,'coach@example.test',now()),(extra_id,'extra@example.test',now());
  INSERT INTO public.profiles(id,role) VALUES (coach_id,'coach');
  BEGIN
    INSERT INTO public.profiles(id,role) VALUES (extra_id,'coach');
    RAISE EXCEPTION 'coach limit bypassed';
  EXCEPTION WHEN SQLSTATE 'PT402' THEN NULL;
  END;

  PERFORM set_config('request.jwt.claim.sub',owner_id::text,true);
  INSERT INTO public.clients(id,coach_id,data,organization_id)
    VALUES('first-client',owner_id,'{}',organization);
  BEGIN
    INSERT INTO public.clients(id,coach_id,data,organization_id)
      VALUES('second-client',owner_id,'{}',organization);
    RAISE EXCEPTION 'client limit bypassed';
  EXCEPTION WHEN SQLSTATE 'PT402' THEN NULL;
  END;
  BEGIN
    PERFORM public.pf_tenant_apply(extra_id,2,'Second organization','#5522dd',
      'owner@example.test','trial',expires_at,2,2);
    RAISE EXCEPTION 'cross-tenant configuration accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
  END;
  BEGIN
    INSERT INTO public.organizations(name) VALUES ('Second organization');
    RAISE EXCEPTION 'second organization accepted by same database';
  EXCEPTION WHEN SQLSTATE '42501' THEN NULL;
  END;

  result := public.pf_tenant_apply(tenant,2,'New brand','#5522dd','owner@example.test','past_due',expires_at,2,2);
  IF result->>'clients_used' <> '1' OR result->>'coaches_used' <> '2' THEN
    RAISE EXCEPTION 'failed transactions corrupted usage';
  END IF;
  UPDATE public.clients SET data='{"existingWorkflow":"preserved"}' WHERE id='first-client';
  BEGIN
    INSERT INTO public.clients(id,coach_id,data,organization_id) VALUES('new-client',owner_id,'{}',organization);
    RAISE EXCEPTION 'past-due subscription accepted capacity increase';
  EXCEPTION WHEN SQLSTATE 'PT402' THEN NULL;
  END;
  BEGIN
    PERFORM public.pf_tenant_apply(tenant,1,'First organization','#229966','owner@example.test','trial',expires_at,1,2);
    RAISE EXCEPTION 'obsolete revision accepted';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
  END;
END $$;

SET ROLE anon;
DO $$
BEGIN
  IF public.pf_tenant_brand()->>'name' <> 'New brand' OR
     (public.pf_tenant_brand() ? 'owner_email') THEN
    RAISE EXCEPTION 'brand incomplete or disclosed owner address';
  END IF;
  IF has_function_privilege(current_user,
       'public.pf_tenant_apply(uuid,integer,text,text,text,text,timestamptz,integer,integer)','EXECUTE') THEN
    RAISE EXCEPTION 'anonymous application allowed';
  END IF;
END $$;
RESET ROLE;
