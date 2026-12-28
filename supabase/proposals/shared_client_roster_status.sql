-- Shared-client roster status: include clients an explicit active assignment
-- lets this verified coach read. Function-only change; no rows or policies move.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $guard$ BEGIN
  IF to_regprocedure('public.pf_joined_client_ids()') IS NULL
    OR to_regprocedure('private.basic_is_coach()') IS NULL
    OR to_regprocedure('private.pf_can_deliver_for_client(text)') IS NULL
    OR EXISTS (
      SELECT FROM pg_proc p
      WHERE p.oid='public.pf_joined_client_ids()'::regprocedure
        AND (NOT p.prosecdef
          OR NOT EXISTS (SELECT FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c
                         WHERE c IN ('search_path=', 'search_path=""'))
          OR position('shared-roster/1' IN p.prosrc) > 0
          OR position('c.coach_id = (select auth.uid())' IN lower(p.prosrc)) = 0)
    )
  THEN RAISE EXCEPTION 'Shared roster status baseline differs; stop' USING ERRCODE='55000'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.pf_joined_client_ids()
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $joined$
  -- shared-roster/1: only IDs the verified coach can already read under RLS.
  SELECT c.id
  FROM public.clients c
  JOIN public.profiles p ON p.client_id = c.id AND p.role = 'client'
  JOIN auth.users u ON u.id = p.id
  WHERE private.basic_is_coach()
    AND (c.coach_id = (SELECT auth.uid()) OR private.pf_can_deliver_for_client(c.id))
    AND u.email_confirmed_at IS NOT NULL
    AND pg_catalog.length(coalesce(u.encrypted_password, '')) > 0;
$joined$;
REVOKE ALL ON FUNCTION public.pf_joined_client_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_joined_client_ids() TO authenticated;
DO $postflight$ BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_proc p
    WHERE p.oid='public.pf_joined_client_ids()'::regprocedure
      AND p.prosecdef
      AND p.provolatile='s'
      AND position('shared-roster/1' IN p.prosrc) > 0
      AND position('pf_can_deliver_for_client' IN p.prosrc) > 0
      AND EXISTS (SELECT FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c
                  WHERE c IN ('search_path=', 'search_path=""'))
  )
    OR NOT has_function_privilege('authenticated','public.pf_joined_client_ids()','EXECUTE')
    OR has_function_privilege('anon','public.pf_joined_client_ids()','EXECUTE')
  THEN RAISE EXCEPTION 'Shared roster status contract or grants are wrong' USING ERRCODE='55000'; END IF;
END $postflight$;
NOTIFY pgrst, 'reload schema';
COMMIT;
