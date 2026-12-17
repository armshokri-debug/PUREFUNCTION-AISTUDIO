-- Review only: removes the optional read contract; never changes workout data.
BEGIN;
DROP FUNCTION IF EXISTS public.pf_workout_coach_labels(text,text[]);
DROP FUNCTION IF EXISTS private.pf_workout_coach_labels(text,text[]);
NOTIFY pgrst,'reload schema';
COMMIT;
