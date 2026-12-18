-- Contabo ca83b59 authorization baseline: narrow private notes only. Existing collaboration, workout writes and attribution are retained.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $guard$ BEGIN
  IF (SELECT md5(prosrc) FROM pg_proc WHERE oid=to_regprocedure('public.pf_write_coach_note(text,text,bigint,text,boolean,boolean)')) IS DISTINCT FROM '10c90c7348526c044e80df58047c08e2'
    OR (SELECT md5(prosrc) FROM pg_proc WHERE oid=to_regprocedure('private.pf_broadcast_client_change()')) IS DISTINCT FROM 'b9b55a6d23e9765c5667c5937a690b3e'
    OR to_regprocedure('private.pf_can_read_private_coach_note(text)') IS NOT NULL
    OR NOT EXISTS (SELECT FROM pg_policies WHERE schemaname='public' AND tablename='coach_notes_secure' AND policyname='notes scoped read' AND qual='(private.pf_can_deliver_for_client(client_id) OR (shared AND (client_id = private.my_client_id())))')
    OR has_table_privilege('authenticated','public.coach_notes_secure','INSERT,UPDATE,DELETE')
    OR has_table_privilege('anon','public.coach_notes_secure','INSERT,UPDATE,DELETE')
  THEN RAISE EXCEPTION 'Unexpected note authorization baseline; stop' USING ERRCODE='55000'; END IF;
END $guard$;
CREATE FUNCTION private.pf_can_read_private_coach_note(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $function$
  SELECT private.pf_can_deliver_for_client(p_client_id) AND EXISTS (
    SELECT 1 FROM public.clients c JOIN public.org_members m
      ON m.organization_id=c.organization_id
    WHERE c.id=p_client_id AND m.user_id=auth.uid() AND m.deactivated_at IS NULL
      AND (c.coach_id=m.user_id OR m.org_role='owner' OR EXISTS (
        SELECT 1 FROM public.coach_client_assignments a
        WHERE a.client_id=c.id AND a.coach_id=m.user_id AND a.revoked_at IS NULL
          AND a.assignment_role='delivering')));
$function$;
REVOKE ALL ON FUNCTION private.pf_can_read_private_coach_note(text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.pf_can_read_private_coach_note(text) TO authenticated;
CREATE POLICY "notes private boundary" ON public.coach_notes_secure AS RESTRICTIVE
FOR SELECT TO authenticated USING (shared OR private.pf_can_read_private_coach_note(client_id));
CREATE OR REPLACE FUNCTION public.pf_write_coach_note(p_client text, p_id text, p_expected bigint, p_text text, p_shared boolean, p_pinned boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- Contributing coaches may work with shared notes, never private ones.
  IF p_text IS NOT NULL AND NOT coalesce(p_shared,false)
    AND NOT coalesce(private.pf_can_read_private_coach_note(p_client),false)
  THEN RAISE EXCEPTION 'Private note access unavailable' USING ERRCODE='42501'; END IF;
  IF p_expected=0 THEN
    INSERT INTO public.coach_notes_secure(id,client_id,date,text,shared,pinned)
    VALUES (p_id,p_client,(statement_timestamp() AT TIME ZONE 'UTC')::date,btrim(p_text),
      coalesce(p_shared,false),coalesce(p_pinned,false)) ON CONFLICT(id) DO NOTHING;
    IF FOUND OR EXISTS (SELECT FROM public.coach_notes_secure WHERE id=p_id AND client_id=p_client
      AND author_id=auth.uid() AND revision=1 AND text=btrim(p_text)
      AND shared=coalesce(p_shared,false) AND pinned=coalesce(p_pinned,false)) THEN RETURN; END IF;
  ELSIF p_text IS NULL THEN
    DELETE FROM public.coach_notes_secure WHERE id=p_id AND client_id=p_client AND revision=p_expected
      AND (shared OR private.pf_can_read_private_coach_note(p_client));
    IF FOUND THEN RETURN; END IF;
  ELSE
    UPDATE public.coach_notes_secure SET text=btrim(p_text),shared=coalesce(p_shared,false),pinned=coalesce(p_pinned,false)
    WHERE id=p_id AND client_id=p_client AND revision=p_expected
      AND (shared OR private.pf_can_read_private_coach_note(p_client));
    IF FOUND THEN RETURN; END IF;
  END IF;
  RAISE EXCEPTION 'Note changed. Refresh first.' USING ERRCODE='40001';
END $function$;
CREATE OR REPLACE FUNCTION private.pf_broadcast_client_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
         AND CASE WHEN TG_TABLE_NAME='coach_notes_secure' THEN
           m.org_role='owner' OR m.user_id=owner OR EXISTS (
             SELECT 1 FROM public.coach_client_assignments a
             WHERE a.client_id=client AND a.coach_id=m.user_id AND a.revoked_at IS NULL
               AND a.assignment_role='delivering')
           OR (TG_OP <> 'INSERT' AND coalesce((to_jsonb(OLD)->>'shared')::boolean,false))
           OR (TG_OP <> 'DELETE' AND coalesce((to_jsonb(NEW)->>'shared')::boolean,false))
         ELSE true END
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
$function$;
NOTIFY pgrst, 'reload schema';
COMMIT;
