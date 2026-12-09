-- Reviewed production inventory. The forward package deliberately excludes the batch proposal.
DO $inventory$
DECLARE
  batch regprocedure := to_regprocedure('public.save_coach_workout_batch(jsonb)');
  results regprocedure := to_regprocedure('public.save_workout_results_secure(text,text,timestamptz,jsonb)');
BEGIN
  IF current_setting('server_version_num')::int / 10000 <> 17
     OR batch IS NULL OR results IS NULL
     OR md5(pg_get_functiondef(batch)) IS DISTINCT FROM '1ea2e4785566d8c7bf492a2a19cac2a0'
     OR md5(pg_get_functiondef(results)) IS DISTINCT FROM '253c56c71ab0f0ad0fba50e7b41dcafb'
     OR NOT EXISTS (SELECT FROM pg_proc WHERE oid=batch AND pg_get_userbyid(proowner)='supabase_admin' AND NOT prosecdef)
     OR NOT EXISTS (SELECT FROM pg_proc WHERE oid=results AND pg_get_userbyid(proowner)='postgres' AND prosecdef)
     OR has_function_privilege('anon',batch,'EXECUTE')
     OR NOT has_function_privilege('authenticated',batch,'EXECUTE')
     OR has_function_privilege('anon',results,'EXECUTE')
     OR NOT has_function_privilege('authenticated',results,'EXECUTE')
  THEN RAISE EXCEPTION 'Contabo PostgreSQL or existing workout RPC differs from the reviewed receipt' USING ERRCODE='55000'; END IF;

  IF to_regclass('public.organizations') IS NOT NULL OR to_regclass('public.org_members') IS NOT NULL
     OR to_regclass('public.locations') IS NOT NULL OR to_regclass('private.program_versions') IS NOT NULL
     OR to_regclass('private.audit_events') IS NOT NULL OR to_regclass('private.org_guidelines') IS NOT NULL
     OR to_regclass('private.client_training_context') IS NOT NULL
     OR to_regclass('private.trainer_program_assignments') IS NOT NULL
     OR to_regprocedure('public.pf_list_trainer_programs()') IS NOT NULL
     OR to_regprocedure('private.pf_broadcast_client_change()') IS NOT NULL
     OR to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL
     OR NOT coalesce((SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('realtime.messages')),false)
     OR EXISTS (SELECT FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('clients_live','workouts_live','coach_messages_live','referrals_live'))
  THEN RAISE EXCEPTION 'Unexpected partial or previously applied Contabo schema' USING ERRCODE='55000'; END IF;

  IF (SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_publication_tables
        WHERE pubname='supabase_realtime' AND schemaname='public')
      IS DISTINCT FROM ARRAY['clients','coach_messages','exercises','messages','referrals','workouts']
  THEN RAISE EXCEPTION 'Legacy publication differs from the reviewed inventory' USING ERRCODE='55000'; END IF;

  IF (SELECT count(*) FROM public.profiles WHERE role='coach') <> 3
     OR (SELECT count(*) FROM private.settings WHERE key='coach_email') <> 1
     OR (SELECT count(*) FROM public.profiles p JOIN auth.users u ON u.id=p.id
         JOIN private.settings s ON s.key='coach_email' AND lower(s.value)=lower(u.email)
         JOIN private.coach_allowlist a ON a.email=lower(u.email)
         WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL) <> 1
  THEN RAISE EXCEPTION 'Existing coach ownership needs a fresh reviewed inventory' USING ERRCODE='55000'; END IF;
END $inventory$;

LOCK TABLE public.clients, public.workouts, public.program_templates, public.coach_client_assignments,
  public.coach_notes_secure, public.coach_messages IN SHARE ROW EXCLUSIVE MODE;
