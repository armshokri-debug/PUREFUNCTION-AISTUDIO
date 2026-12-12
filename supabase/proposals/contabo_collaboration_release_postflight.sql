-- Postflight inside the release transaction: verify the collaboration contract,
-- the revoked direct-write bypass, unchanged Head Coach authority and preserved
-- client/assignment data before COMMIT can succeed.
DO $verify$
DECLARE
  before_state record;
  after_state record;
  publication text[];
BEGIN
  -- Contract shape: the RPCs exist, are SECURITY DEFINER with a pinned empty
  -- search path, and only authenticated roles may execute them.
  IF to_regprocedure('public.pf_list_client_coach_access(text)') IS NULL
     OR to_regprocedure('public.pf_set_client_coach_access(text,uuid,text,text)') IS NULL
     OR to_regprocedure('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)') IS NULL
     OR EXISTS (SELECT FROM pg_proc p WHERE p.oid IN (
          'public.pf_list_client_coach_access(text)'::regprocedure,
          'public.pf_set_client_coach_access(text,uuid,text,text)'::regprocedure,
          'public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)'::regprocedure)
        WHERE NOT p.prosecdef
           OR NOT EXISTS (SELECT FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c
                          WHERE c IN ('search_path=', 'search_path=""')))
     OR has_function_privilege('anon','public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)','EXECUTE')
     OR has_function_privilege('anon','public.pf_set_client_coach_access(text,uuid,text,text)','EXECUTE')
     OR has_function_privilege('anon','public.pf_list_client_coach_access(text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.pf_set_client_coach_access(text,uuid,text,text)','EXECUTE')
     OR NOT has_function_privilege('authenticated','public.pf_list_client_coach_access(text)','EXECUTE')
  THEN RAISE EXCEPTION 'Collaboration RPC contract or grants are wrong' USING ERRCODE='55000'; END IF;

  -- The collaboration edits keep their reviewed version semantics.
  IF position('canEdit' IN pg_get_functiondef('public.pf_get_training_context(text)'::regprocedure)) = 0
     OR position('can_manage_client' IN pg_get_functiondef('public.pf_save_training_context(text,bigint,jsonb)'::regprocedure)) = 0
     OR position('40001' IN pg_get_functiondef('public.pf_save_training_context(text,bigint,jsonb)'::regprocedure)) = 0
     OR position('40001' IN pg_get_functiondef('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)'::regprocedure)) = 0
  THEN RAISE EXCEPTION 'Pinned context or note version contract is missing' USING ERRCODE='55000'; END IF;

  -- The optimistic-concurrency bypass stays closed: no browser role may write
  -- notes directly, and the revision guard exists.
  IF has_table_privilege('authenticated','public.coach_notes_secure','INSERT')
     OR has_table_privilege('authenticated','public.coach_notes_secure','UPDATE')
     OR has_table_privilege('authenticated','public.coach_notes_secure','DELETE')
     OR has_table_privilege('anon','public.coach_notes_secure','INSERT')
     OR has_table_privilege('anon','public.coach_notes_secure','UPDATE')
     OR has_table_privilege('anon','public.coach_notes_secure','DELETE')
  THEN RAISE EXCEPTION 'Direct note writes are still available to browser roles' USING ERRCODE='55000'; END IF;
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.coach_notes_secure'::regclass
       AND attname='revision' AND attnotnull AND NOT attisdropped)
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
       AND tgname='collaboration_note_revision' AND tgrelid='public.coach_notes_secure'::regclass)
  THEN RAISE EXCEPTION 'Note revision guard is missing' USING ERRCODE='55000'; END IF;

  -- Private Realtime: the three live triggers exist, the publication is
  -- unchanged (only exercises and messages), and legacy tables stay out.
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
        AND tgfoid='private.pf_broadcast_client_change()'::regprocedure
        AND tgname IN ('collaboration_notes_live','collaboration_context_live')) <> 2
     OR NOT EXISTS (SELECT FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
        AND tgname='collaboration_assignments_live'
        AND tgrelid='public.coach_client_assignments'::regclass)
  THEN RAISE EXCEPTION 'Collaboration live triggers are incomplete' USING ERRCODE='55000'; END IF;
  SELECT array_agg(tablename::text ORDER BY tablename) INTO publication
    FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public';
  IF publication IS DISTINCT FROM ARRAY['exercises','messages'] THEN
    RAISE EXCEPTION 'Private Realtime publication changed during the release' USING ERRCODE='55000';
  END IF;

  -- Data preservation: additive only. Head Coach authority and every client
  -- ownership and assignment survive unchanged.
  SELECT * INTO before_state FROM pf_collaboration_baseline;
  SELECT
    (SELECT count(*) FROM public.clients) AS clients,
    (SELECT count(*) FROM public.coach_client_assignments WHERE revoked_at IS NULL) AS active_assignments,
    (SELECT count(*) FROM public.coach_notes_secure) AS notes,
    (SELECT count(*) FROM public.org_members WHERE deactivated_at IS NULL) AS active_members,
    (SELECT count(*) FROM public.org_members WHERE org_role='owner' AND deactivated_at IS NULL) AS owners,
    has_table_privilege('authenticated','public.coach_notes_secure','SELECT') AS notes_select,
    (SELECT md5(coalesce(string_agg(coalesce(id::text,'')||':'||coalesce(organization_id::text,'')||':'
        ||coalesce(coach_id::text,''), ',' ORDER BY id),'')) FROM public.clients) AS client_shape,
    (SELECT md5(coalesce(string_agg(coach_id::text||':'||client_id::text||':'||assignment_role::text, ','
        ORDER BY coach_id, client_id),'')) FROM public.coach_client_assignments WHERE revoked_at IS NULL) AS assignment_shape
    INTO after_state;
  IF after_state.clients IS DISTINCT FROM before_state.clients
     OR after_state.active_assignments IS DISTINCT FROM before_state.active_assignments
     OR after_state.notes IS DISTINCT FROM before_state.notes
     OR after_state.active_members IS DISTINCT FROM before_state.active_members
     OR after_state.owners IS DISTINCT FROM before_state.owners
     OR after_state.notes_select IS DISTINCT FROM before_state.notes_select
     OR after_state.client_shape IS DISTINCT FROM before_state.client_shape
     OR after_state.assignment_shape IS DISTINCT FROM before_state.assignment_shape
  THEN RAISE EXCEPTION 'Release changed existing clients, assignments or memberships' USING ERRCODE='55000'; END IF;

  IF (SELECT count(*) FROM public.profiles p JOIN auth.users u ON u.id=p.id
        JOIN private.settings s ON s.key='coach_email' AND lower(s.value)=lower(u.email)
        JOIN private.coach_allowlist a ON a.email=lower(u.email)
        WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL) <> 1
  THEN RAISE EXCEPTION 'Head Coach authority did not survive the release' USING ERRCODE='55000'; END IF;
END $verify$;
NOTIFY pgrst, 'reload schema';