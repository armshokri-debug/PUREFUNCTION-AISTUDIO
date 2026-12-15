-- Roll back the additive reads while preserving every application record.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DROP FUNCTION IF EXISTS public.pf_roster_summaries(date);
DROP FUNCTION IF EXISTS public.pf_client_workouts(text, date, int);
NOTIFY pgrst, 'reload schema';
COMMIT;
