-- Shared-client read access for assigned contributing trainers (P0 incident).
-- Reported failure: a trainer cannot access a client registered by another
-- trainer. Deployed `pf_can_read_client` = own client OR pf_can_deliver_for_client,
-- and the delivery predicate accepts only assignment_role = 'delivering' — so a
-- Head-Coach grant of 'contributing' leaves the client invisible to the granted
-- trainer, even though the assignment, the Shared Access UI and the private
-- Realtime signals already exist.
--
-- This proposal widens only reads, never deletes, never grants, and never
-- creates a self-assignment path: every grant still flows through the existing
-- administrator RPC `pf_set_client_coach_access` and the org-membership rules.
-- It is a strict superset of the current read behavior for every role.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF to_regprocedure('private.pf_can_read_client(text)') IS NULL
    OR to_regclass('public.coach_client_assignments') IS NULL
    OR to_regclass('public.org_members') IS NULL
    OR NOT EXISTS (SELECT FROM pg_policies WHERE schemaname='public' AND tablename='clients'
      AND policyname='clients scoped read') THEN
    RAISE EXCEPTION 'Expected collaboration schema not found' USING ERRCODE='55000';
  END IF;
  IF EXISTS (SELECT FROM pg_proc WHERE proname='pf_can_read_client'
      AND pronamespace='private'::regnamespace
      AND prosrc LIKE '%pf_assigned_to_client%') THEN
    RAISE EXCEPTION 'Shared-client read access already applied' USING ERRCODE='55000';
  END IF;
END $preflight$;

-- The assigned-trainer predicate: an active, unrevoked contributing or
-- delivering assignment inside the client's organization. Read-only use.
CREATE FUNCTION private.pf_assigned_to_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.clients c
    JOIN public.coach_client_assignments a
      ON a.client_id = c.id AND a.coach_id = auth.uid()
      AND a.revoked_at IS NULL AND a.assignment_role IN ('contributing', 'delivering')
    JOIN public.org_members m
      ON m.user_id = auth.uid() AND m.organization_id = c.organization_id
      AND m.deactivated_at IS NULL
    WHERE c.id = p_client_id);
$f$;

-- Strict superset of the deployed read predicate: own client OR owning coach
-- OR delivering assignment (unchanged) OR any active assigned role.
CREATE OR REPLACE FUNCTION private.pf_can_read_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT coalesce(p_client_id = private.my_client_id(), false)
    OR private.pf_can_deliver_for_client(p_client_id)
    OR private.pf_assigned_to_client(p_client_id);
$f$;

-- Shared coaching notes: a contributing trainer can read only the SHARED notes
-- of an assigned client. Private notes stay behind pf_can_deliver_for_client,
-- exactly as today. Delivery-only semantics are unchanged.
ALTER POLICY "notes scoped read" ON public.coach_notes_secure USING (
  private.pf_can_deliver_for_client(client_id)
  OR (private.pf_assigned_to_client(client_id) AND shared)
  OR (shared AND client_id = private.my_client_id()));

REVOKE ALL ON FUNCTION private.pf_assigned_to_client(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.pf_assigned_to_client(text) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
