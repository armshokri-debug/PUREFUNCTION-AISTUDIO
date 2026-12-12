-- Reviewed Contabo inventory for the coach-collaboration release. Read-only.
-- Runs inside the release transaction, before any change, and captures the
-- baseline the postflight compares against.
DO $inventory$
DECLARE
  publication text[];
  collab_applied boolean;
BEGIN
  IF current_setting('server_version_num')::int / 10000 <> 17 THEN
    RAISE EXCEPTION 'Contabo PostgreSQL major version differs from the reviewed receipt' USING ERRCODE='55000';
  END IF;

  -- The secure coach release (Phase 1 core, private Realtime, trainer library)
  -- must already be deployed and must not be replayed here.
  IF to_regclass('public.organizations') IS NULL
     OR to_regclass('public.org_members') IS NULL
     OR to_regclass('public.coach_client_assignments') IS NULL
     OR to_regclass('private.client_training_context') IS NULL
     OR to_regclass('private.trainer_program_assignments') IS NULL
     OR to_regprocedure('private.pf_broadcast_client_change()') IS NULL
     OR to_regprocedure('public.pf_get_training_context(text)') IS NULL
     OR to_regprocedure('public.pf_save_training_context(text,bigint,jsonb)') IS NULL
     OR to_regprocedure('public.pf_list_trainer_programs()') IS NULL
     OR NOT EXISTS (SELECT FROM pg_policies WHERE schemaname='realtime' AND tablename='messages'
       AND policyname='phase1 user topic boundary')
  THEN RAISE EXCEPTION 'Secure coach release baseline not found; hold and review' USING ERRCODE='55000'; END IF;

  -- Single-application guard: the collaboration objects must not exist yet.
  SELECT to_regprocedure('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)') IS NOT NULL
      OR to_regprocedure('public.pf_list_client_coach_access(text)') IS NOT NULL
      OR to_regprocedure('public.pf_set_client_coach_access(text,uuid,text,text)') IS NOT NULL
      OR to_regprocedure('private.pf_collaboration_note_revision()') IS NOT NULL
      OR EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.coach_notes_secure'::regclass
        AND attname='revision' AND NOT attisdropped)
    INTO collab_applied;
  IF collab_applied THEN
    RAISE EXCEPTION 'Coach collaboration is already applied; never replay this release' USING ERRCODE='55000';
  END IF;

  -- Exactly one verified Head Coach owns the installation.
  IF (SELECT count(*) FROM private.settings WHERE key='coach_email') <> 1
     OR (SELECT count(*) FROM public.profiles p JOIN auth.users u ON u.id=p.id
         JOIN private.settings s ON s.key='coach_email' AND lower(s.value)=lower(u.email)
         JOIN private.coach_allowlist a ON a.email=lower(u.email)
         WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL) <> 1
  THEN RAISE EXCEPTION 'Existing head coach identity needs a fresh reviewed inventory' USING ERRCODE='55000'; END IF;

  SELECT array_agg(tablename::text ORDER BY tablename) INTO publication
    FROM pg_publication_tables WHERE pubname='supabase_realtime' AND schemaname='public';
  IF publication IS DISTINCT FROM ARRAY['exercises','messages'] THEN
    RAISE EXCEPTION 'Private Realtime cutover differs from the reviewed inventory' USING ERRCODE='55000';
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
      AND tgfoid='private.pf_broadcast_client_change()'::regprocedure
      AND tgrelid IN ('public.clients'::regclass,'public.workouts'::regclass,
        'public.coach_messages'::regclass,'public.referrals'::regclass)) <> 4
  THEN RAISE EXCEPTION 'Private Realtime triggers differ from the reviewed inventory' USING ERRCODE='55000'; END IF;
END $inventory$;

-- Freeze the tables this release touches or reads for its preservation proof.
LOCK TABLE public.clients, public.coach_client_assignments, public.workouts,
  public.coach_notes_secure IN SHARE ROW EXCLUSIVE MODE;

-- The baseline is compared by the postflight inside the same transaction.
CREATE TEMP TABLE pf_collaboration_baseline ON COMMIT DROP AS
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
      ORDER BY coach_id, client_id),'')) FROM public.coach_client_assignments WHERE revoked_at IS NULL) AS assignment_shape;
