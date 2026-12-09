DO $verify$
BEGIN
  IF md5(pg_get_functiondef('public.save_coach_workout_batch(jsonb)'::regprocedure))
       IS DISTINCT FROM '1ea2e4785566d8c7bf492a2a19cac2a0'
     OR position('Invalid set duration' IN pg_get_functiondef('public.save_workout_results_secure(text,text,timestamptz,jsonb)'::regprocedure))=0
  THEN RAISE EXCEPTION 'Existing batch or timed-result contract changed unexpectedly' USING ERRCODE='55000'; END IF;
  IF (SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public')
      IS DISTINCT FROM ARRAY['exercises','messages']
     OR (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
         AND tgfoid='private.pf_broadcast_client_change()'::regprocedure
         AND tgrelid IN ('public.clients'::regclass,'public.workouts'::regclass,'public.coach_messages'::regclass,'public.referrals'::regclass))<>4
  THEN RAISE EXCEPTION 'Private Realtime cutover incomplete' USING ERRCODE='55000'; END IF;
  IF (SELECT count(*) FROM public.organizations)<>1
     OR (SELECT count(*) FROM public.org_members m JOIN public.profiles p ON p.id=m.user_id
         WHERE p.role='coach' AND m.deactivated_at IS NULL)<>3
     OR (SELECT count(*) FROM public.org_members WHERE org_role='owner' AND deactivated_at IS NULL
          AND private.pf_head_coach_email(user_id))<>1
  THEN RAISE EXCEPTION 'Existing head coach or organization membership did not carry through' USING ERRCODE='55000'; END IF;
END $verify$;
