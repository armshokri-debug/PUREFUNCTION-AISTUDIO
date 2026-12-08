-- Shared integration order for clean Supabase rehearsals only.
-- The caller restores the reviewed application schema and runs clean-target.sql first.
\set ON_ERROR_STOP on
\ir ../../proposals/coaching_intelligence_phase1.sql
\ir ../../proposals/phase1_coach_acceptance.sql
\ir ../../proposals/coaching_intelligence_phase1_realtime.sql
\ir ../../../platform/sql/tenant-plane.sql

BEGIN;
DO $check$
DECLARE
  apply_rpc text := 'public.pf_tenant_apply(uuid,integer,text,text,text,text,timestamptz,integer,integer)';
  batch_rpc text := 'public.save_coach_workout_batch(jsonb)';
  tenant uuid := 'c08f9c35-f8f2-4703-9ee8-a9ba0f4a60b6';
  receipt jsonb;
BEGIN
  IF NOT has_function_privilege('service_role', apply_rpc, 'EXECUTE')
      OR has_function_privilege('authenticated', apply_rpc, 'EXECUTE')
      OR has_function_privilege('anon', apply_rpc, 'EXECUTE')
      OR NOT has_function_privilege('authenticated', batch_rpc, 'EXECUTE')
      OR has_function_privilege('anon', batch_rpc, 'EXECUTE')
      OR (SELECT prosecdef FROM pg_proc WHERE oid=batch_rpc::regprocedure)
  THEN RAISE EXCEPTION 'Phase 4 RPC grant or security mode mismatch'; END IF;

  IF EXISTS (
    SELECT FROM pg_publication_tables WHERE pubname='supabase_realtime'
      AND schemaname='public' AND tablename IN ('clients','workouts','coach_messages','referrals')
  ) OR (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
      AND tgname IN ('clients_live','workouts_live','coach_messages_live','referrals_live')
      AND tgfoid='private.pf_broadcast_client_change()'::regprocedure) <> 4
  THEN RAISE EXCEPTION 'Phase 4 Realtime catalog mismatch'; END IF;

  receipt := public.pf_tenant_apply(tenant,1,'Schema rehearsal','#225566','schema-owner@example.test',
    'trial','2099-01-01T00:00:00Z',25,2);
  IF receipt IS DISTINCT FROM jsonb_build_object('id',tenant,'revision',1,'clients_used',0,'coaches_used',0)
      OR EXISTS (SELECT FROM auth.users) OR EXISTS (SELECT FROM storage.objects)
  THEN RAISE EXCEPTION 'Phase 4 clean enrollment receipt mismatch'; END IF;
END $check$;
ROLLBACK;
