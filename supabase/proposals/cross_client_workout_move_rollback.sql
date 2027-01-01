-- Roll back only the additive cross-client group move RPC.
-- No workout, client, note, assessment, coach_messages row or other record is
-- deleted or changed. Already-moved workouts stay where they are; the app falls
-- back to the single-workout move path when this RPC is absent.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DROP FUNCTION IF EXISTS public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb);
NOTIFY pgrst, 'reload schema';
COMMIT;
