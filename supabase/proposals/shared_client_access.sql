-- Shared-client read access for assigned trainers (P0 incident), written
-- against the verified deployed catalog (run 50371803481 diagnostic):
--   clients scoped read  = basic_is_coach() AND coach_id = auth.uid()
--                          OR id = my_client_id()
--   workouts scoped read = same shape on client_id
--   notes scoped read    = can_manage_client(client_id)
--                          OR (shared AND client_id = my_client_id())
--   auth functions       = basic_is_coach(), can_manage_client(p_client_id),
--                          my_client_id()   — no pf_can_read_client exists.
-- The reported incident: an administrator grant of a contributing assignment
-- does not appear in any read policy, so the granted trainer cannot see the
-- client registered by another trainer.
--
-- This proposal widens ONLY the three read policies with an assignment-based
-- term; every other policy, grant and the ownership model stay byte-identical.
-- All grants still flow through the existing administrator assignment RPC; no
-- self-assignment path is added. Strictly additive and replay-refused.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF to_regprocedure('private.pf_can_read_client(text)') IS NOT NULL
    OR to_regprocedure('private.pf_assigned_to_client(text)') IS NOT NULL
    OR to_regclass('public.coach_client_assignments') IS NULL
    OR (SELECT count(*) FROM pg_policies WHERE schemaname='public'
        AND tablename='clients' AND policyname IN
        ('clients scoped read', 'clients scoped update', 'clients scoped delete')) <> 3
    OR (SELECT count(*) FROM pg_policies WHERE schemaname='public'
        AND tablename='workouts' AND policyname IN
        ('workouts scoped read', 'workouts coach update', 'workouts coach delete')) <> 3
    OR (SELECT count(*) FROM pg_policies WHERE schemaname='public'
        AND tablename='coach_notes_secure' AND policyname='notes scoped read') <> 1 THEN
    RAISE EXCEPTION 'Expected deployed authorization contract not found' USING ERRCODE='55000';
  END IF;
END $preflight$;

-- An active, unrevoked contributing or delivering assignment for this client.
CREATE FUNCTION private.pf_assigned_to_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.coach_client_assignments a
    WHERE a.client_id = p_client_id AND a.coach_id = auth.uid()
      AND a.revoked_at IS NULL AND a.assignment_role IN ('contributing', 'delivering'));
$f$;

ALTER POLICY "clients scoped read" ON public.clients USING (
  (private.basic_is_coach() AND coach_id = auth.uid())
  OR (id = private.my_client_id())
  OR private.pf_assigned_to_client(id));

ALTER POLICY "workouts scoped read" ON public.workouts USING (
  (private.basic_is_coach() AND client_id IN (
     SELECT c.id FROM public.clients c WHERE c.coach_id = auth.uid()))
  OR (client_id = private.my_client_id())
  OR private.pf_assigned_to_client(client_id));

ALTER POLICY "notes scoped read" ON public.coach_notes_secure USING (
  private.can_manage_client(client_id)
  OR (private.pf_assigned_to_client(client_id) AND shared)
  OR (shared AND client_id = private.my_client_id()));

REVOKE ALL ON FUNCTION private.pf_assigned_to_client(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.pf_assigned_to_client(text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;

-- Rollback (owner-approved window only): restore the three read policies to
-- the deployed predicates above and drop the helper function. Assignment rows
-- and all user data are untouched.
