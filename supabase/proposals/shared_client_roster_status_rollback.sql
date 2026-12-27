-- Owner-gated reversal of shared_client_roster_status.sql. Restores the prior
-- owner-only joined status function; no rows or policies move.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $guard$ BEGIN
  IF to_regprocedure('public.pf_joined_client_ids()') IS NULL
    OR EXISTS (
      SELECT FROM pg_proc p
      WHERE p.oid='public.pf_joined_client_ids()'::regprocedure
        AND (position('shared-roster/1' IN p.prosrc) = 0 OR NOT p.prosecdef)
    )
  THEN RAISE EXCEPTION 'Shared roster status baseline differs; stop' USING ERRCODE='55000'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.pf_joined_client_ids()
RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  select c.id
  from public.clients c
  join public.profiles p on p.client_id = c.id and p.role = 'client'
  join auth.users u on u.id = p.id
  where c.coach_id = (select auth.uid())
    and private.basic_is_coach()
    and u.email_confirmed_at is not null
    and pg_catalog.length(coalesce(u.encrypted_password, '')) > 0;
$$;
REVOKE ALL ON FUNCTION public.pf_joined_client_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_joined_client_ids() TO authenticated;
DO $postflight$ BEGIN
  IF EXISTS (
    SELECT FROM pg_proc p
    WHERE p.oid='public.pf_joined_client_ids()'::regprocedure
      AND (position('shared-roster/1' IN p.prosrc) > 0 OR NOT p.prosecdef)
  )
    OR NOT has_function_privilege('authenticated','public.pf_joined_client_ids()','EXECUTE')
    OR has_function_privilege('anon','public.pf_joined_client_ids()','EXECUTE')
  THEN RAISE EXCEPTION 'Shared roster status rollback failed' USING ERRCODE='55000'; END IF;
END $postflight$;
NOTIFY pgrst, 'reload schema';
COMMIT;
