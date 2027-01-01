-- Additive cross-client group workout move RPC.
-- Apply only in an approved isolated environment, or under a separate explicit
-- production approval. This proposal creates/replaces one function only: no
-- table, policy, trigger or row outside the moved workout rows is changed.
--
-- Contract (cross-client-workout-move/1):
--  * server-side permission for BOTH clients (private.can_manage_client),
--    checked before and after locking the client rows;
--  * expected version of BOTH client rows plus the expected version of every
--    moved workout row;
--  * deterministic lock order: client rows by id, then workout rows by id;
--  * every destination day must be empty; an occupied day aborts the batch;
--  * every source workout must be planned with no recorded result, including a
--    weight-only edited load (logged kg different from the prescribed load);
--  * all moves succeed or the whole function statement rolls back;
--  * workout IDs, all data fields and notes stay intact; only client_id, date
--    and data.date change; the returned version is the server updated_at;
--  * repeating the exact already-committed request is idempotent and returns
--    the existing server versions without another write.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $guard$
BEGIN
  IF to_regprocedure('private.can_manage_client(text)') IS NULL
     OR to_regclass('public.clients') IS NULL
     OR to_regclass('public.workouts') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid = 'public.workouts'::regclass
         AND contype = 'u'
         AND pg_get_constraintdef(oid) = 'UNIQUE (client_id, date)'
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_attribute
       WHERE attrelid = 'public.clients'::regclass AND attname = 'updated_at' AND NOT attisdropped
     )
     OR NOT EXISTS (
       SELECT 1 FROM pg_attribute
       WHERE attrelid = 'public.workouts'::regclass AND attname = 'updated_at' AND NOT attisdropped
     )
  THEN
    RAISE EXCEPTION 'Cross-client workout move prerequisites are missing' USING ERRCODE = '55000';
  END IF;
END
$guard$;

CREATE OR REPLACE FUNCTION public.pf_move_workouts_between_clients(
  p_source_client text,
  p_destination_client text,
  p_source_version timestamptz,
  p_destination_version timestamptz,
  p_moves jsonb
)
RETURNS TABLE(workout_id text, updated_version timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $move$
-- marker: cross-client-workout-move/1
DECLARE
  item jsonb;
  move_id text;
  source_date date;
  target_date date;
  expected_version timestamptz;
  live public.workouts%ROWTYPE;
  source_client public.clients%ROWTYPE;
  destination_client public.clients%ROWTYPE;
  locked_clients integer;
  moved_version timestamptz;
  already_moved boolean;
BEGIN
  IF auth.uid() IS NULL
     OR p_source_client IS NULL
     OR p_destination_client IS NULL
     OR p_source_client = p_destination_client
     OR p_source_version IS NULL
     OR p_destination_version IS NULL
     OR jsonb_typeof(p_moves) IS DISTINCT FROM 'array'
  THEN
    RAISE EXCEPTION 'Invalid cross-client workout move' USING ERRCODE = '22023';
  END IF;

  IF jsonb_array_length(p_moves) NOT BETWEEN 1 AND 100
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_moves) j
       GROUP BY j->>'id' HAVING count(*) > 1
     )
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_moves) j
       GROUP BY j->>'source_date' HAVING count(*) > 1
     )
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_moves) j
       GROUP BY j->>'target_date' HAVING count(*) > 1
     )
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_moves) j
       WHERE jsonb_typeof(j) IS DISTINCT FROM 'object'
         OR coalesce(length(btrim(j->>'id')), 0) NOT BETWEEN 1 AND 180
         OR coalesce(j->>'source_date', '') !~ '^\d{4}-\d{2}-\d{2}$'
         OR coalesce(j->>'target_date', '') !~ '^\d{4}-\d{2}-\d{2}$'
         OR jsonb_typeof(j->'expected_version') IS DISTINCT FROM 'string'
     )
  THEN
    RAISE EXCEPTION 'Invalid cross-client workout move' USING ERRCODE = '22023';
  END IF;

  -- Permission for both sides before any lock; repeated after locking client
  -- rows so a revocation that raced the lock cannot slip through.
  IF NOT coalesce(private.can_manage_client(p_source_client), false)
     OR NOT coalesce(private.can_manage_client(p_destination_client), false)
  THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE = '42501';
  END IF;

  -- Deterministic lock order: both client rows first, sorted by id.
  PERFORM 1
    FROM public.clients c
   WHERE c.id IN (p_source_client, p_destination_client)
   ORDER BY c.id
   FOR UPDATE;
  SELECT count(*) INTO locked_clients
    FROM public.clients c
   WHERE c.id IN (p_source_client, p_destination_client);
  IF locked_clients IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE = '42501';
  END IF;
  IF NOT coalesce(private.can_manage_client(p_source_client), false)
     OR NOT coalesce(private.can_manage_client(p_destination_client), false)
  THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO source_client FROM public.clients c WHERE c.id = p_source_client;
  SELECT * INTO destination_client FROM public.clients c WHERE c.id = p_destination_client;
  IF source_client.id IS NULL OR destination_client.id IS NULL THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE = '42501';
  END IF;
  IF source_client.updated_at IS DISTINCT FROM p_source_version
     OR destination_client.updated_at IS DISTINCT FROM p_destination_version
  THEN
    RAISE EXCEPTION 'Client changed. Refresh first.' USING ERRCODE = 'PT409';
  END IF;

  -- Validate and lock every workout row in a fixed id order before changing
  -- anything. Any failure aborts the whole function transaction.
  FOR item IN
    SELECT value FROM jsonb_array_elements(p_moves) ORDER BY value->>'id'
  LOOP
    move_id := item->>'id';
    source_date := (item->>'source_date')::date;
    target_date := (item->>'target_date')::date;
    expected_version := (item->>'expected_version')::timestamptz;

    SELECT * INTO live FROM public.workouts w WHERE w.id = move_id FOR UPDATE;
    IF live.id IS NULL OR live.data->>'id' IS DISTINCT FROM move_id THEN
      RAISE EXCEPTION 'Workout changed. Refresh first.' USING ERRCODE = 'PT409';
    END IF;

    already_moved := live.client_id = p_destination_client
      AND live.date = target_date
      AND live.data->>'date' = target_date::text;
    IF NOT already_moved AND NOT (
      live.client_id = p_source_client
      AND live.date = source_date
      AND live.updated_at = expected_version
    ) THEN
      RAISE EXCEPTION 'Workout changed. Refresh first.' USING ERRCODE = 'PT409';
    END IF;

    -- Reject recorded results of any kind, including a weight-only edited load.
    IF live.data->>'status' IS DISTINCT FROM 'planned'
       OR live.data->>'completedAt' IS NOT NULL
       OR live.data->>'sessionRpe' IS NOT NULL
       OR NULLIF(btrim(coalesce(live.data->>'clientFeedback', '')), '') IS NOT NULL
       OR EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(live.data->'blocks') = 'array'
                  THEN live.data->'blocks' ELSE '[]'::jsonb END
           ) AS b(value)
          WHERE b.value->>'rpe' IS NOT NULL
             OR CASE WHEN jsonb_typeof(b.value->'pain') = 'boolean'
                     THEN (b.value->>'pain')::boolean ELSE false END
             OR NULLIF(btrim(coalesce(b.value->>'clientNote', '')), '') IS NOT NULL
             OR EXISTS (
               SELECT 1
                 FROM jsonb_array_elements(
                   CASE WHEN jsonb_typeof(b.value->'loggedSets') = 'array'
                        THEN b.value->'loggedSets' ELSE '[]'::jsonb END
                 ) AS s(value)
                WHERE CASE WHEN jsonb_typeof(s.value->'completed') = 'boolean'
                           THEN (s.value->>'completed')::boolean ELSE false END
                   OR s.value->>'reps' IS NOT NULL
                   OR s.value->>'durationSec' IS NOT NULL
                   OR s.value->>'durationLeftSec' IS NOT NULL
                   OR s.value->>'durationRightSec' IS NOT NULL
                   OR (
                     s.value->>'kg' IS NOT NULL
                     AND (s.value->>'kg')::numeric IS DISTINCT FROM (b.value->>'loadKg')::numeric
                   )
             )
       )
    THEN
      RAISE EXCEPTION 'Workout has recorded results' USING ERRCODE = 'PT409';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.workouts other
      WHERE other.client_id = p_destination_client
        AND other.date = target_date
        AND other.id <> move_id
    ) THEN
      RAISE EXCEPTION 'Destination day occupied' USING ERRCODE = '23505';
    END IF;
  END LOOP;

  -- Apply every move in the same deterministic id order. Every moved row keeps
  -- all of its data except data.date; the server updated_at is the new version.
  FOR item IN
    SELECT value FROM jsonb_array_elements(p_moves) ORDER BY value->>'id'
  LOOP
    move_id := item->>'id';
    target_date := (item->>'target_date')::date;
    SELECT * INTO live FROM public.workouts w WHERE w.id = move_id FOR UPDATE;
    IF live.client_id = p_destination_client AND live.date = target_date
       AND live.data->>'date' = target_date::text
    THEN
      workout_id := move_id;
      updated_version := live.updated_at;
      RETURN NEXT;
      CONTINUE;
    END IF;
    UPDATE public.workouts w
       SET client_id = p_destination_client,
           date = target_date,
           data = live.data || jsonb_build_object('date', target_date::text),
           updated_at = clock_timestamp()
     WHERE w.id = move_id
     RETURNING w.updated_at INTO moved_version;
    workout_id := move_id;
    updated_version := moved_version;
    RETURN NEXT;
  END LOOP;
END;
$move$;

REVOKE ALL ON FUNCTION public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb) TO authenticated;

DO $postflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = 'public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb)'::regprocedure
      AND p.prosecdef
      AND EXISTS (
        SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) c
        WHERE c IN ('search_path=', 'search_path=""')
      )
      AND position('cross-client-workout-move/1' IN p.prosrc) > 0
  ) THEN
    RAISE EXCEPTION 'Cross-client workout move RPC contract is wrong' USING ERRCODE = '55000';
  END IF;
  IF NOT has_function_privilege(
       'authenticated',
       'public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb)',
       'EXECUTE'
     )
     OR has_function_privilege(
       'anon',
       'public.pf_move_workouts_between_clients(text,text,timestamptz,timestamptz,jsonb)',
       'EXECUTE'
     )
  THEN
    RAISE EXCEPTION 'Cross-client workout move RPC grants are wrong' USING ERRCODE = '55000';
  END IF;
END
$postflight$;

NOTIFY pgrst, 'reload schema';
COMMIT;
