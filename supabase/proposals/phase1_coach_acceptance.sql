-- Release prerequisite. Apply only to an approved isolated environment or under a separate production approval.
BEGIN;

CREATE OR REPLACE FUNCTION public.save_coach_workout_batch(p_changes jsonb)
RETURNS TABLE(workout_id text, updated_version timestamptz)
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO ''
AS $batch$
DECLARE item jsonb; live public.workouts%ROWTYPE; expected timestamptz;
BEGIN
  IF auth.uid() IS NULL OR jsonb_typeof(p_changes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid workout batch' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_changes) NOT BETWEEN 1 AND 1000 OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_changes) j
    GROUP BY j->>'id' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Invalid workout batch size or duplicate ID' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_changes) ORDER BY value->>'id' LOOP
    workout_id := item->>'id';
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' OR workout_id IS NULL
       OR jsonb_typeof(item->'data') IS DISTINCT FROM 'object'
       OR item->'data'->>'id' IS DISTINCT FROM workout_id
       OR item->'data'->>'date' IS DISTINCT FROM item->>'date'
       OR NOT coalesce(private.can_manage_client(item->>'client_id'), false) THEN
      RAISE EXCEPTION 'Invalid or unauthorized workout' USING ERRCODE = '42501';
    END IF;
    expected := (item->>'expected_version')::timestamptz;
    SELECT * INTO live FROM public.workouts w
      WHERE w.id = workout_id AND w.client_id = item->>'client_id' FOR UPDATE;
    IF FOUND THEN
      IF live.data = item->'data' AND live.date::text = item->>'date' THEN
        -- A retry after a lost response must acknowledge an identical write.
        updated_version := live.updated_at;
      ELSIF expected IS NULL OR live.updated_at IS DISTINCT FROM expected THEN
        RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
      ELSE
        UPDATE public.workouts w SET data = item->'data', date = (item->>'date')::date,
          updated_at = clock_timestamp() WHERE w.id = workout_id
          RETURNING w.updated_at INTO STRICT updated_version;
      END IF;
    ELSIF expected IS NOT NULL THEN
      RAISE EXCEPTION 'VERSION_CONFLICT' USING ERRCODE = '40001';
    ELSE
      INSERT INTO public.workouts (id, client_id, date, data)
        VALUES (workout_id, item->>'client_id', (item->>'date')::date, item->'data')
        RETURNING updated_at INTO updated_version;
    END IF;
    RETURN NEXT;
  END LOOP;
END;
$batch$;

REVOKE ALL ON FUNCTION public.save_coach_workout_batch(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_coach_workout_batch(jsonb) TO authenticated;

-- Extend the locked result-field whitelist without replacing the deployed
-- authorization, version-conflict handling or any existing integrity patch.
DO $duration$
DECLARE
  fn regprocedure := 'public.save_workout_results_secure(text,text,timestamptz,jsonb)';
  ddl text;
  accepted text := $s$(s.value - 'setNumber' - 'kg' - 'reps' - 'completed')$s$;
  marker text := $s$   b := (b - 'loggedSets' - 'rpe' - 'pain' - 'clientNote') ||$s$;
  checks text := $sql$
   IF (SELECT jsonb_agg(item->'setNumber' ORDER BY item->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') item)
      IS DISTINCT FROM
      (SELECT jsonb_agg(item->'setNumber' ORDER BY item->'setNumber') FROM jsonb_array_elements(b->'loggedSets') item) THEN
     RAISE EXCEPTION 'Set numbers must match prescription' USING ERRCODE='22023';
   END IF;
   IF EXISTS (
     SELECT 1
       FROM jsonb_array_elements(patch->'loggedSets') proposed
       CROSS JOIN unnest(ARRAY['durationSec','durationLeftSec','durationRightSec']) AS keys(field)
       WHERE CASE jsonb_typeof(proposed.value->field)
         WHEN 'number' THEN (proposed.value->>field)::numeric NOT BETWEEN 0 AND 86400
         WHEN 'null' THEN false
         ELSE proposed.value ? field
       END
   ) THEN RAISE EXCEPTION 'Invalid set duration' USING ERRCODE='22023'; END IF;
   -- An older app omits duration keys. Preserve these values unless explicitly cleared.
   patch := jsonb_set(patch, '{loggedSets}', coalesce((
     SELECT jsonb_agg(coalesce((
       SELECT jsonb_object_agg(oldfields.key, oldfields.value)
       FROM jsonb_array_elements(b->'loggedSets') original
       CROSS JOIN LATERAL jsonb_each(original.value) oldfields
       WHERE original.value->'setNumber' = proposed.value->'setNumber'
         AND oldfields.key IN ('durationSec','durationLeftSec','durationRightSec')
     ), '{}'::jsonb) || proposed.value ORDER BY proposed.ordinality)
     FROM jsonb_array_elements(patch->'loggedSets') WITH ORDINALITY AS proposed(value, ordinality)
   ), '[]'::jsonb));
$sql$;
BEGIN
  ddl := pg_get_functiondef(fn);
  IF strpos(ddl, 'Invalid set duration') > 0 THEN RETURN; END IF;
  IF (SELECT NOT prosecdef OR NOT ('search_path=""' = ANY(proconfig)) FROM pg_proc WHERE oid=fn)
     OR strpos(ddl, 'private.my_client_id()') = 0 OR strpos(ddl, 'FOR UPDATE') = 0
     OR (length(ddl) - length(replace(ddl, accepted, ''))) <> length(accepted)
     OR (length(ddl) - length(replace(ddl, marker, ''))) <> length(marker) THEN
    RAISE EXCEPTION 'Result RPC source drift. Review catalog before applying.';
  END IF;
  EXECUTE replace(replace(ddl, accepted,
    $s$(s.value - 'setNumber' - 'kg' - 'reps' - 'completed' - 'durationSec' - 'durationLeftSec' - 'durationRightSec')$s$),
    marker, checks || marker);
END;
$duration$;
COMMIT;
