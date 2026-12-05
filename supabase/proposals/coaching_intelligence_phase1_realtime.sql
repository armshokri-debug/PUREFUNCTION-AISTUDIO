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
     OR to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN
    RAISE EXCEPTION 'the Realtime service is not present: apply this file on a Supabase stack'
      USING ERRCODE = '55000';
  END IF;
END $rt$;

GRANT USAGE ON SCHEMA realtime TO authenticated;
GRANT SELECT ON realtime.messages TO authenticated;

-- Receive only one's own topic: an active member of an organization, or a
-- client account for its own client row. A stranger, a removed member and any
-- other account are refused.
DROP POLICY IF EXISTS "phase1 user topic read" ON realtime.messages;
CREATE POLICY "phase1 user topic read" ON realtime.messages FOR SELECT TO authenticated
  USING (
    realtime.topic() = 'user:' || auth.uid()::text
    AND (private.pf_is_active_member() OR EXISTS (
      SELECT 1 FROM public.profiles p WHERE p.id = auth.uid() AND p.role = 'client'))
  );

-- A browser never publishes into a user topic: only the database does.
DROP POLICY IF EXISTS "phase1 user topic write" ON realtime.messages;
CREATE POLICY "phase1 user topic write" ON realtime.messages FOR INSERT TO authenticated
  WITH CHECK (false);

-- Signal each change to every member who may still read that client, resolved
-- again for each change, and carry identifiers only.
CREATE OR REPLACE FUNCTION private.pf_broadcast_client_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE row jsonb; client text; org uuid; member uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN row := to_jsonb(OLD); ELSE row := to_jsonb(NEW); END IF;
  IF TG_TABLE_NAME = 'clients' THEN
    client := row ->> 'id';
    org := nullif(row ->> 'organization_id', '')::uuid;
  ELSE
    client := row ->> 'client_id';
    SELECT c.organization_id INTO org FROM public.clients c WHERE c.id = client;
  END IF;
  IF client IS NULL OR org IS NULL THEN RETURN NULL; END IF;
  -- The audience holds the active coaches who may read this client and the
  -- client themselves: the one whose row changed is told, nobody else.
  FOR member IN
    SELECT audience.user_id FROM (
      SELECT m.user_id FROM public.org_members m
       WHERE m.organization_id = org AND m.deactivated_at IS NULL
         AND (m.org_role = 'owner' OR EXISTS (
           SELECT 1 FROM public.coach_client_assignments a
            WHERE a.client_id = client AND a.coach_id = m.user_id
              AND a.revoked_at IS NULL
              AND a.assignment_role IN ('primary', 'contributing', 'delivering')))
      UNION
      SELECT p.id FROM public.profiles p WHERE p.role = 'client' AND p.client_id = client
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
