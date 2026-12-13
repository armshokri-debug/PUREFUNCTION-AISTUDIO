-- Roll back the frontend first. Retain every assignment, note and context row.
BEGIN;
SET LOCAL lock_timeout='5s';
DROP TRIGGER collaboration_assignments_live ON public.coach_client_assignments;
DROP TRIGGER collaboration_context_live ON private.client_training_context;
DROP TRIGGER collaboration_notes_live ON public.coach_notes_secure;
DROP TRIGGER collaboration_note_revision ON public.coach_notes_secure;
DROP FUNCTION public.pf_list_client_coach_access(text), public.pf_set_client_coach_access(text,uuid,text,text),
  public.pf_write_coach_note(text,text,bigint,text,boolean,boolean);
DROP FUNCTION private.pf_collaboration_assignment_signal(), private.pf_collaboration_note_revision();
ALTER POLICY "notes scoped read" ON public.coach_notes_secure
  USING (private.can_manage_client(client_id) OR (shared AND client_id=private.my_client_id()));
-- Restore the legacy frontend's direct note writes, which the upgrade revoked
-- in favour of the versioned RPC.
GRANT INSERT, UPDATE, DELETE ON public.coach_notes_secure TO authenticated, anon;
CREATE OR REPLACE FUNCTION public.pf_get_training_context(p_client text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_client IS NULL OR (NOT coalesce(private.can_manage_client(p_client),false) AND private.my_client_id() IS DISTINCT FROM p_client)
  THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  RETURN (SELECT jsonb_build_object('data',data,'version',version) FROM private.client_training_context WHERE client_id=p_client);
END $$;
CREATE OR REPLACE FUNCTION public.pf_save_training_context(p_client text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rev bigint;
BEGIN
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_data->'goals') IS DISTINCT FROM 'array' OR jsonb_typeof(p_data->'limitations') IS DISTINCT FROM 'array'
    OR octet_length(p_data::text)>40000 THEN RAISE EXCEPTION 'Invalid goals or limitations' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g
      WHERE coalesce(length(btrim(g->>'label')),0) NOT BETWEEN 1 AND 200 OR jsonb_typeof(g->'patterns') IS DISTINCT FROM 'array')
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'limitations') l
      WHERE coalesce(l->>'kind','') NOT IN ('movement','exercise','equipment')
        OR coalesce(length(btrim(l->>'value')),0) NOT BETWEEN 1 AND 200) THEN
    RAISE EXCEPTION 'Invalid goal or limitation entry' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g CROSS JOIN LATERAL jsonb_array_elements(g->'patterns') p
    WHERE jsonb_typeof(p)<>'string') THEN RAISE EXCEPTION 'Invalid movement tag' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('trainer-context:' || p_client,0));
  INSERT INTO private.client_training_context AS c(client_id,data)
    SELECT p_client,p_data WHERE p_version=0 OR EXISTS (SELECT FROM private.client_training_context WHERE client_id=p_client)
    ON CONFLICT (client_id) DO UPDATE SET data=excluded.data,version=c.version+1 WHERE c.version=p_version
    RETURNING version INTO rev;
  IF rev IS NULL THEN RAISE EXCEPTION 'Client context changed. Reload to retry.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;

CREATE OR REPLACE FUNCTION private.pf_broadcast_client_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE row jsonb; client text; org uuid; owner uuid; member uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN row := to_jsonb(OLD); ELSE row := to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME = 'clients' THEN
    client := row ->> 'id';
    org := nullif(row ->> 'organization_id', '')::uuid;
    owner := nullif(row ->> 'coach_id', '')::uuid;
  ELSE
    client := row ->> CASE WHEN TG_TABLE_NAME='referrals' THEN 'referrer_client_id' ELSE 'client_id' END;
    SELECT c.organization_id,c.coach_id INTO org,owner FROM public.clients c WHERE c.id = client;
  END IF;
  IF client IS NULL OR org IS NULL THEN RETURN NULL; END IF;
  -- The audience holds the active coaches who may read this client and the
  -- client themselves: the one whose row changed is told, nobody else.
  FOR member IN
    SELECT audience.user_id FROM (
      SELECT m.user_id FROM public.org_members m
      JOIN public.profiles p ON p.id=m.user_id AND p.role='coach'
      JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
      JOIN private.coach_allowlist l ON l.email=lower(u.email)
       WHERE m.organization_id = org AND m.deactivated_at IS NULL
         AND (m.org_role = 'owner' OR m.user_id=owner OR EXISTS (
           SELECT 1 FROM public.coach_client_assignments a
            WHERE a.client_id = client AND a.coach_id = m.user_id
              AND a.revoked_at IS NULL
              AND a.assignment_role IN ('primary', 'contributing', 'delivering')))
      UNION
      SELECT p.id FROM public.profiles p JOIN auth.users u ON u.id=p.id
       WHERE p.role = 'client' AND p.client_id = client AND u.email_confirmed_at IS NOT NULL
    ) audience
  LOOP
    PERFORM realtime.send(
      jsonb_build_object('table', TG_TABLE_NAME, 'operation', TG_OP, 'client_id', client),
      'change', 'user:' || member, true);
  END LOOP;
  RETURN NULL;
END;
$f$;
NOTIFY pgrst, 'reload schema';
COMMIT;
