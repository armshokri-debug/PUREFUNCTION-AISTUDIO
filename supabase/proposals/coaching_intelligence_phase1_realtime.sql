-- Phase 1 secure live delivery. It lives beside the main proposal only because
-- a plain PostgreSQL acceptance run has no Realtime service to attach to; apply
-- it right after coaching_intelligence_phase1.sql on a Supabase stack.
--
-- Section 8 of the main proposal keeps every client-owned table out of the
-- table stream, because Postgres Changes authorises a join once and then streams
-- every row change to every subscriber. Live updates return here as a private
-- Broadcast per client: the server authorises each subscriber with the same rule
-- as a SQL read, rechecks it when a token is refreshed or a channel rejoins, and
-- nothing a browser sends can reach a client topic.
BEGIN;

DO $rt$
BEGIN
  IF to_regclass('realtime.messages') IS NULL
     OR to_regprocedure('realtime.send(jsonb,text,text,boolean)') IS NULL THEN
    RAISE EXCEPTION 'the Realtime service is not present: apply this file on a Supabase stack'
      USING ERRCODE = '55000';
  END IF;
END $rt$;

-- Receive a client's own topic only while the sender may still read that client.
DROP POLICY IF EXISTS "phase1 client topic read" ON realtime.messages;
CREATE POLICY "phase1 client topic read" ON realtime.messages FOR SELECT TO authenticated
  USING (private.pf_can_read_client(split_part(realtime.topic(), ':', 2)));

-- A browser never publishes into a client topic: only the database does.
DROP POLICY IF EXISTS "phase1 client topic write" ON realtime.messages;
CREATE POLICY "phase1 client topic write" ON realtime.messages FOR INSERT TO authenticated
  WITH CHECK (false);

-- Send each change to that client's private topic only. The row is read as JSON
-- because `clients` has `id` where the other tables have `client_id`, and a
-- record field that does not exist fails the whole statement at compile time.
CREATE OR REPLACE FUNCTION private.pf_broadcast_client_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE row jsonb; target text;
BEGIN
  IF TG_OP = 'DELETE' THEN row := to_jsonb(OLD); ELSE row := to_jsonb(NEW); END IF;
  target := row ->> 'client_id';
  IF target IS NULL AND TG_TABLE_NAME = 'clients' THEN target := row ->> 'id'; END IF;
  IF target IS NULL THEN RETURN NULL; END IF;
  PERFORM realtime.send(
    jsonb_build_object('table', TG_TABLE_NAME, 'operation', TG_OP,
                       'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE row END,
                       'old_record', CASE WHEN TG_OP = 'DELETE' THEN row ELSE NULL END),
    'change', 'client:' || target, true);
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
