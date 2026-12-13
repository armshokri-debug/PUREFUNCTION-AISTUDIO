-- Phase 1 secure live delivery. It lives beside the main proposal only because
-- a plain PostgreSQL acceptance run has no Realtime service to attach to; apply
-- it right after coaching_intelligence_phase1.sql on a Supabase stack.
--
-- Section 8 keeps every client-owned table out of the table stream, because
-- Postgres Changes authorises a join once and then streams every row change.
-- Live updates return here as a signal, never as data: the database resolves the
-- audience for each change and sends three identifiers to that person's own
-- private topic. Authorization therefore runs at delivery time, so a subscriber
-- whose access was revoked while the connection stayed open receives nothing at
-- all, and no row content can ever reach a cached subscription. The application
-- then re-reads the row through RLS, which remains the authority.
BEGIN;

DO $rt$
BEGIN
  IF to_regclass('realtime.messages') IS NULL
     OR to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL
     OR NOT coalesce((SELECT relrowsecurity FROM pg_class WHERE oid=to_regclass('realtime.messages')), false) THEN
    RAISE EXCEPTION 'the Realtime service is not present: apply this file on a Supabase stack'
      USING ERRCODE = '55000';
  END IF;
END $rt$;

GRANT USAGE ON SCHEMA realtime TO authenticated;
GRANT SELECT ON realtime.messages TO authenticated;

-- Reserve the application's topic namespace even when other permissive
-- policies exist. Leave policies for other broadcast topics in place.
CREATE POLICY "phase1 user topic read" ON realtime.messages FOR SELECT TO authenticated
  USING (
    extension = 'broadcast' AND realtime.topic() = 'user:' || auth.uid()::text
    AND (private.pf_is_active_member() OR private.my_client_id() IS NOT NULL)
  );
CREATE POLICY "phase1 user topic boundary" ON realtime.messages AS RESTRICTIVE FOR SELECT TO PUBLIC
  USING (
    (coalesce(realtime.topic(), '') NOT LIKE 'user:%' AND topic NOT LIKE 'user:%')
    OR (extension = 'broadcast' AND realtime.topic() = 'user:' || auth.uid()::text
      AND (private.pf_is_active_member() OR private.my_client_id() IS NOT NULL))
  );
CREATE POLICY "phase1 user topic write" ON realtime.messages AS RESTRICTIVE FOR INSERT TO PUBLIC
  WITH CHECK (coalesce(realtime.topic(), '') NOT LIKE 'user:%' AND topic NOT LIKE 'user:%');

-- Signal each change to every member who may still read that client, resolved
-- again for each change, and carry identifiers only.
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
REVOKE ALL ON FUNCTION private.pf_broadcast_client_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS clients_live ON public.clients;
CREATE TRIGGER clients_live AFTER INSERT OR UPDATE OR DELETE ON public.clients
  FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();
DROP TRIGGER IF EXISTS workouts_live ON public.workouts;
CREATE TRIGGER workouts_live AFTER INSERT OR UPDATE OR DELETE ON public.workouts
  FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();
DROP TRIGGER IF EXISTS coach_messages_live ON public.coach_messages;
CREATE TRIGGER coach_messages_live AFTER INSERT OR UPDATE OR DELETE ON public.coach_messages
  FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();
DROP TRIGGER IF EXISTS referrals_live ON public.referrals;
CREATE TRIGGER referrals_live AFTER INSERT OR UPDATE OR DELETE ON public.referrals
  FOR EACH ROW EXECUTE FUNCTION private.pf_broadcast_client_change();

COMMIT;
