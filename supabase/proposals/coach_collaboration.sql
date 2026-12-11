-- Additive upgrade for the Contabo coach release after private Realtime and trainer library.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF to_regprocedure('public.pf_get_training_context(text)') IS NULL
    OR to_regprocedure('private.pf_broadcast_client_change()') IS NULL
    OR to_regprocedure('private.pf_note_attribution()') IS NULL
    OR NOT EXISTS (SELECT FROM pg_policies WHERE schemaname='realtime' AND tablename='messages'
      AND policyname='phase1 user topic boundary')
    OR EXISTS (SELECT FROM pg_publication_tables WHERE pubname='supabase_realtime'
      AND tablename IN ('clients','coach_client_assignments','coach_notes_secure','client_training_context')) THEN
    RAISE EXCEPTION 'Expected secure coach release not found' USING ERRCODE='55000';
  END IF;
END $preflight$;

CREATE FUNCTION public.pf_list_client_coach_access(p_client text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE org uuid := private.pf_org_of_client(p_client);
BEGIN
  IF org IS NULL OR NOT private.pf_is_org_owner(org) THEN
    RAISE EXCEPTION 'Client access management unavailable' USING ERRCODE='42501';
  END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
    'id',p.id,'role',CASE WHEN c.coach_id=p.id THEN 'primary' ELSE a.assignment_role END,
    'label',coalesce(nullif(btrim(p.display_name),''),u.email))
    ORDER BY coalesce(nullif(btrim(p.display_name),''),u.email),p.id)
    FROM public.profiles p LEFT JOIN public.org_members m ON m.user_id=p.id
    JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
    JOIN private.coach_allowlist l ON l.email=lower(u.email)
    JOIN public.clients c ON c.id=p_client
    LEFT JOIN public.coach_client_assignments a ON a.client_id=c.id AND a.coach_id=p.id AND a.revoked_at IS NULL
    WHERE p.role='coach' AND (
      (m.organization_id=org AND m.deactivated_at IS NULL AND m.org_role<>'owner')
      OR (m.user_id IS NULL AND (SELECT count(*) FROM public.organizations)=1))), '[]'::jsonb);
END $$;

CREATE FUNCTION public.pf_set_client_coach_access(p_client text,p_coach uuid,p_role text,p_expected text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE org uuid; owner uuid; prior_role text;
BEGIN
  org := private.pf_org_of_client(p_client);
  IF org IS NULL OR NOT private.pf_is_org_owner(org) THEN
    RAISE EXCEPTION 'Client access management unavailable' USING ERRCODE='42501';
  END IF;
  SELECT organization_id,coach_id INTO org,owner FROM public.clients WHERE id=p_client FOR NO KEY UPDATE;
  IF org IS NULL OR NOT private.pf_is_org_owner(org) OR p_coach IS NULL OR p_coach=owner
    OR (p_role IS NOT NULL AND p_role NOT IN ('contributing','delivering')) OR NOT EXISTS (
      SELECT FROM public.profiles p JOIN auth.users u ON u.id=p.id AND u.email_confirmed_at IS NOT NULL
      JOIN private.coach_allowlist l ON l.email=lower(u.email) WHERE p.id=p_coach AND p.role='coach'
    ) THEN RAISE EXCEPTION 'Coach access change unavailable' USING ERRCODE='42501'; END IF;
  -- Match the existing first-client enrollment rule on the single-org installation.
  -- Multiple organizations always require a pre-existing explicit membership.
  IF p_role IS NOT NULL AND (SELECT count(*) FROM public.organizations)=1 THEN
    INSERT INTO public.org_members(user_id,organization_id,org_role) VALUES(p_coach,org,'trainer')
      ON CONFLICT(user_id) DO NOTHING;
  END IF;
  IF NOT EXISTS (SELECT FROM public.org_members WHERE user_id=p_coach AND organization_id=org
    AND deactivated_at IS NULL AND org_role<>'owner') THEN
    RAISE EXCEPTION 'Coach access change unavailable' USING ERRCODE='42501';
  END IF;
  SELECT assignment_role INTO prior_role FROM public.coach_client_assignments
    WHERE client_id=p_client AND coach_id=p_coach AND revoked_at IS NULL;
  IF prior_role IS NOT DISTINCT FROM p_role THEN RETURN; END IF;
  IF prior_role IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'Coach access changed. Refresh first.' USING ERRCODE='40001';
  END IF;
  IF p_role IS NULL THEN
    UPDATE public.coach_client_assignments SET revoked_at=statement_timestamp() WHERE client_id=p_client AND coach_id=p_coach;
  ELSE
    INSERT INTO public.coach_client_assignments AS a(coach_id,client_id,assignment_role)
    VALUES(p_coach,p_client,p_role)
    ON CONFLICT(coach_id,client_id) DO UPDATE SET assignment_role=excluded.assignment_role,revoked_at=NULL;
  END IF;
END $$;

CREATE FUNCTION private.pf_collaboration_assignment_signal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE target uuid; client text; before_role text; after_role text;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    target:=OLD.coach_id; client:=OLD.client_id;
    IF OLD.revoked_at IS NULL THEN before_role:=OLD.assignment_role; END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    target:=NEW.coach_id; client:=NEW.client_id;
    IF NEW.revoked_at IS NULL THEN after_role:=NEW.assignment_role; END IF;
  END IF;
  IF before_role IS DISTINCT FROM after_role AND EXISTS (
    SELECT FROM public.clients c JOIN public.org_members m ON m.organization_id=c.organization_id
    WHERE c.id=client AND m.user_id=target AND m.deactivated_at IS NULL
  ) THEN
    PERFORM realtime.send(jsonb_build_object('table','coach_client_assignments','operation','UPDATE','client_id',client),
      'change','user:' || target,true);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER collaboration_assignments_live AFTER INSERT OR UPDATE OR DELETE ON public.coach_client_assignments
FOR EACH ROW EXECUTE FUNCTION private.pf_collaboration_assignment_signal();

CREATE OR REPLACE FUNCTION public.pf_get_training_context(p_client text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_client IS NULL OR (NOT coalesce(private.pf_can_read_client(p_client),false))
  THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  RETURN jsonb_build_object(
    'data', (SELECT data FROM private.client_training_context WHERE client_id=p_client),
    'version', coalesce((SELECT version FROM private.client_training_context WHERE client_id=p_client),0),
    'canEdit', private.can_manage_client(p_client));
END $$;
CREATE OR REPLACE FUNCTION public.pf_save_training_context(p_client text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rev bigint;
BEGIN
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_data->'goals') IS DISTINCT FROM 'array' OR jsonb_typeof(p_data->'limitations') IS DISTINCT FROM 'array'
    OR octet_length(p_data::text)>40000 THEN RAISE EXCEPTION 'Invalid goals or limitations' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g
      WHERE coalesce(length(btrim(g->>'label')),0) NOT BETWEEN 1 AND 200 OR jsonb_typeof(g->'patterns') IS DISTINCT FROM 'array'
        OR (g ? 'term' AND coalesce(g->>'term','') NOT IN ('short','long')))
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'limitations') l
      WHERE coalesce(l->>'kind','') NOT IN ('movement','exercise','equipment')
        OR coalesce(length(btrim(l->>'value')),0) NOT BETWEEN 1 AND 200) THEN
    RAISE EXCEPTION 'Invalid goal or limitation entry' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g CROSS JOIN LATERAL jsonb_array_elements(g->'patterns') p
    WHERE jsonb_typeof(p)<>'string') THEN RAISE EXCEPTION 'Invalid movement tag' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('trainer-context:' || p_client,0));
  PERFORM 1 FROM public.clients WHERE id=p_client FOR NO KEY UPDATE;
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  INSERT INTO private.client_training_context AS c(client_id,data)
    SELECT p_client,p_data WHERE p_version=0 OR EXISTS (SELECT FROM private.client_training_context WHERE client_id=p_client)
    ON CONFLICT (client_id) DO UPDATE SET data=excluded.data,version=c.version+1 WHERE c.version=p_version
    RETURNING version INTO rev;
  IF rev IS NULL THEN RAISE EXCEPTION 'Client context changed. Reload to retry.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;


ALTER POLICY "notes scoped read" ON public.coach_notes_secure USING (
  private.pf_can_deliver_for_client(client_id) OR (shared AND client_id=private.my_client_id()));
ALTER TABLE public.coach_notes_secure ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 1;
CREATE FUNCTION private.pf_collaboration_note_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  NEW.revision := CASE WHEN TG_OP='INSERT' THEN 1 ELSE OLD.revision+1 END;
  RETURN NEW;
END $$;
CREATE TRIGGER collaboration_note_revision BEFORE INSERT OR UPDATE ON public.coach_notes_secure
FOR EACH ROW EXECUTE FUNCTION private.pf_collaboration_note_revision();

-- NULL text is deletion. Revision 0 means a new, idempotently retriable note.
CREATE FUNCTION public.pf_write_coach_note(p_client text,p_id text,p_expected bigint,p_text text,p_shared boolean,p_pinned boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501';
  END IF;
  PERFORM 1 FROM public.clients WHERE id=p_client FOR NO KEY UPDATE;
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501';
  END IF;
  IF p_id IS NULL OR length(p_id) NOT BETWEEN 1 AND 180 OR p_expected IS NULL OR p_expected<0
    OR (p_text IS NULL AND p_expected=0)
    OR (p_text IS NOT NULL AND length(btrim(p_text)) NOT BETWEEN 1 AND 10000)
  THEN RAISE EXCEPTION 'Invalid note' USING ERRCODE='22023'; END IF;
  IF p_expected=0 THEN
    INSERT INTO public.coach_notes_secure(id,client_id,date,text,shared,pinned)
    VALUES (p_id,p_client,(statement_timestamp() AT TIME ZONE 'UTC')::date,btrim(p_text),
      coalesce(p_shared,false),coalesce(p_pinned,false)) ON CONFLICT(id) DO NOTHING;
    IF FOUND OR EXISTS (SELECT FROM public.coach_notes_secure WHERE id=p_id AND client_id=p_client
      AND author_id=auth.uid() AND revision=1 AND text=btrim(p_text)
      AND shared=coalesce(p_shared,false) AND pinned=coalesce(p_pinned,false)) THEN RETURN; END IF;
  ELSIF p_text IS NULL THEN
    DELETE FROM public.coach_notes_secure WHERE id=p_id AND client_id=p_client AND revision=p_expected;
    IF FOUND THEN RETURN; END IF;
  ELSE
    UPDATE public.coach_notes_secure SET text=btrim(p_text),shared=coalesce(p_shared,false),pinned=coalesce(p_pinned,false)
    WHERE id=p_id AND client_id=p_client AND revision=p_expected;
    IF FOUND THEN RETURN; END IF;
  END IF;
  RAISE EXCEPTION 'Note changed. Refresh first.' USING ERRCODE='40001';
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
         AND CASE WHEN TG_TABLE_NAME = 'coach_notes_secure' THEN
           (TG_OP <> 'INSERT' AND coalesce((to_jsonb(OLD)->>'shared')::boolean,false))
           OR (TG_OP <> 'DELETE' AND coalesce((to_jsonb(NEW)->>'shared')::boolean,false))
         ELSE true END
    ) audience
  LOOP
    PERFORM realtime.send(
      jsonb_build_object('table', TG_TABLE_NAME, 'operation', TG_OP, 'client_id', client),
      'change', 'user:' || member, true);
  END LOOP;
  RETURN NULL;
END;
$f$;

CREATE TRIGGER collaboration_notes_live AFTER INSERT OR UPDATE OR DELETE ON public.coach_notes_secure
FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();
CREATE TRIGGER collaboration_context_live AFTER INSERT OR UPDATE OR DELETE ON private.client_training_context
FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();

REVOKE ALL ON FUNCTION private.pf_collaboration_assignment_signal(), private.pf_collaboration_note_revision(),
  public.pf_list_client_coach_access(text), public.pf_set_client_coach_access(text,uuid,text,text),
  public.pf_write_coach_note(text,text,bigint,text,boolean,boolean) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.pf_list_client_coach_access(text), public.pf_set_client_coach_access(text,uuid,text,text),
  public.pf_write_coach_note(text,text,bigint,text,boolean,boolean) TO authenticated;
-- Every note mutation must pass through pf_write_coach_note so the revision
-- check cannot be bypassed. Reads stay open through RLS; the SECURITY DEFINER
-- note RPCs keep working for coaches and clients.
REVOKE INSERT, UPDATE, DELETE ON public.coach_notes_secure FROM authenticated, anon;
NOTIFY pgrst, 'reload schema';
COMMIT;
