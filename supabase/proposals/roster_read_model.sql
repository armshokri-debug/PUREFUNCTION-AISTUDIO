-- Roster read model: additive, read-only RPCs for the Phase 1 scoped read path.
--
-- SECURITY INVOKER on purpose. Every row these functions return is a row the
-- caller's row-level-security policies already allow on a direct SELECT, so
-- they cannot widen anyone's view: coach, shared contributor, athlete and anon
-- see exactly what the tables show them. The acceptance test asserts that
-- parity per role. No privilege is granted, no policy changes, no data moves.
--
-- The two RPCs:
--   pf_roster_summaries(date)  one bounded summary row per RLS-visible client;
--                              no workout documents, no assessment payloads;
--                              aggregate dates computed inside the database
--                              over the existing (client_id, date) index.
--   pf_client_workouts(...)    one client's history, newest first, keyset by
--                              date (unique (client_id, date) makes the date a
--                              sufficient cursor), hard-capped page size.
--
-- Dashboard dates are relative to the viewer's local calendar date. Workout
-- markers and strength calculations scan the last 28 days; earlier history
-- is read separately through the per-client keyset.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='clients' AND rowsecurity)
    OR NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='workouts' AND rowsecurity)
    OR to_regclass('public.workouts_client_date_idx') IS NULL
    OR to_regprocedure('public.pf_client_workouts(text,date,int)') IS NOT NULL
    OR to_regprocedure('public.pf_roster_summaries(date)') IS NOT NULL
    OR to_regprocedure('public.pf_roster_summaries()') IS NOT NULL THEN
    RAISE EXCEPTION 'Core roster schema not found, or read model already present' USING ERRCODE='55000';
  END IF;
END $preflight$;

CREATE FUNCTION public.pf_roster_summaries(p_today date DEFAULT CURRENT_DATE) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  WITH calendar AS (
    SELECT coalesce(p_today, CURRENT_DATE) AS today,
           date_trunc('week', coalesce(p_today, CURRENT_DATE)::timestamp)::date AS monday
  )
  SELECT coalesce(jsonb_agg(summary ORDER BY summary->>'id'), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id', c.id,
      'email', c.email,
      'updatedAt', c.updated_at,
      'name', coalesce(c.data->>'name', ''),
      'avatarId', coalesce(c.data->>'avatarId', ''),
      'photoUrl', c.data->>'photoUrl',
      'archived', coalesce(c.data->'archived' = 'true'::jsonb, false),
      'isTestClient', coalesce(c.data->'isTestClient' = 'true'::jsonb, false),
      'invitedAt', c.data->>'invitedAt',
      'phaseNumber', coalesce((c.data->>'phaseNumber')::int, 1),
      'phaseName', coalesce(c.data->>'phaseName', 'Reposition'),
      'currentWeek', coalesce((c.data->>'currentWeek')::int, 0),
      'adherenceCompleted', w.completed,
      'adherenceTotal', w.scheduled,
      'nextAssessmentDays', 0,
      'lastAssessmentDate', (SELECT max(value->>'date') FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(c.data->'assessments') = 'array' THEN c.data->'assessments' ELSE '[]'::jsonb END)
        WHERE value->>'date' ~ '^\d{4}-\d{2}-\d{2}$' AND value->>'date' <= d.today::text),
      'lastSessionDate', (SELECT max(date) FROM public.workouts WHERE client_id = c.id),
      'nextDueDate', upcoming.date,
      'lastPainDate', w.pain_date,
      'lastMissedDate', w.last_missed,
      'dashboard', jsonb_build_object(
        'completed', w.completed, 'scheduled', w.scheduled, 'elapsed', w.elapsed, 'missed', w.missed,
        'hasProgram', upcoming.date IS NOT NULL OR w.completed_today,
        'painName', w.pain_name, 'strengthName', w.strength_name, 'strengthDrop', w.strength_drop
      )
    ) AS summary
    FROM public.clients c
    CROSS JOIN calendar d
    LEFT JOIN LATERAL (
      SELECT min(date) AS date FROM public.workouts
      WHERE client_id = c.id AND date >= d.today AND data->>'status' = 'planned'
    ) upcoming ON true
    CROSS JOIN LATERAL (
      WITH recent AS MATERIALIZED (
        SELECT date, data->>'status' AS status, data->'blocks' AS blocks FROM public.workouts
        WHERE client_id = c.id AND date BETWEEN d.today - 27 AND d.today
      ), counts AS (
        SELECT count(*) FILTER (WHERE date >= d.monday AND status = 'completed') AS completed,
               count(*) FILTER (WHERE date >= d.monday) AS scheduled,
               count(*) FILTER (WHERE date >= d.monday AND (date < d.today OR status IN ('completed', 'missed'))) AS elapsed,
               count(*) FILTER (WHERE (date >= d.today - 13 AND date < d.today AND status IS DISTINCT FROM 'completed')
                                        OR (date = d.today AND status = 'missed')) AS missed,
               coalesce(bool_or(date = d.today AND status = 'completed'), false) AS completed_today,
               max(date) FILTER (WHERE status = 'missed') AS last_missed
        FROM recent
      ), pain AS (
        SELECT wo.date, coalesce(b.value->>'name', '') AS name FROM recent wo
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(wo.blocks) = 'array' THEN wo.blocks ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS b(value, position)
        WHERE wo.date >= d.today - 13 AND b.value->'pain' = 'true'::jsonb
        ORDER BY wo.date DESC, b.position
        LIMIT 1
      ), logged AS (
        SELECT wo.date, b.position, b.value->>'exerciseId' AS exercise, coalesce(b.value->>'name', '') AS name,
          CASE WHEN jsonb_typeof(s.value->'kg') = 'number' THEN (s.value->>'kg')::double precision END AS kg,
          CASE WHEN jsonb_typeof(s.value->'reps') = 'number' THEN (s.value->>'reps')::double precision END AS reps
        FROM recent wo
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(wo.blocks) = 'array' THEN wo.blocks ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS b(value, position)
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(b.value->'loggedSets') = 'array' THEN b.value->'loggedSets' ELSE '[]'::jsonb END
        ) AS s(value)
        WHERE wo.status = 'completed' AND s.value->'completed' = 'true'::jsonb
          AND nullif(b.value->>'exerciseId', '') IS NOT NULL
      ), daily AS (
        SELECT exercise, date,
          max(CASE WHEN reps = 1 THEN kg ELSE kg * (1.0 + reps / 30.0) END) AS best,
          (array_agg(name ORDER BY position))[1] AS name
        FROM logged
        WHERE kg > 0 AND reps BETWEEN 1 AND 10 AND reps = trunc(reps)
        GROUP BY exercise, date
      ), series AS (
        SELECT exercise, (array_agg(name ORDER BY date))[1] AS name, array_agg(best ORDER BY date DESC) AS best
        FROM daily GROUP BY exercise
      ), changes AS (
        SELECT exercise, name, (best[3] - best[1]) / best[3] * 100 AS drop
        FROM series WHERE best[3] > best[2] AND best[2] > best[1]
      ), strength AS (
        SELECT name, floor(drop + 0.5)::int AS drop
        FROM changes WHERE drop >= 10 ORDER BY drop DESC, exercise COLLATE "C" LIMIT 1
      )
      SELECT counts.*, pain.date AS pain_date, pain.name AS pain_name,
             strength.name AS strength_name, strength.drop AS strength_drop
      FROM counts LEFT JOIN pain ON true LEFT JOIN strength ON true
    ) w
  ) summaries
$$;

CREATE FUNCTION public.pf_client_workouts(p_client text, p_before_date date DEFAULT NULL, p_limit int DEFAULT 60)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(row ORDER BY row->>'date' DESC), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id', w.id, 'client_id', w.client_id, 'date', w.date,
      'data', w.data, 'updatedAt', w.updated_at
    ) AS row
    FROM public.workouts w
    WHERE w.client_id = p_client
      AND (p_before_date IS NULL OR w.date < p_before_date)
    ORDER BY w.date DESC
    LIMIT greatest(1, least(coalesce(p_limit, 60), 200))
  ) pages
$$;

REVOKE ALL ON FUNCTION public.pf_roster_summaries(date),
  public.pf_client_workouts(text, date, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pf_roster_summaries(date),
  public.pf_client_workouts(text, date, int) TO authenticated;
DO $postflight$
BEGIN
  IF NOT has_function_privilege('authenticated', 'public.pf_roster_summaries(date)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.pf_client_workouts(text,date,int)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.pf_roster_summaries(date)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.pf_client_workouts(text,date,int)', 'EXECUTE')
     OR EXISTS (SELECT FROM pg_proc WHERE oid IN (
           'public.pf_roster_summaries(date)'::regprocedure,
           'public.pf_client_workouts(text,date,int)'::regprocedure
        ) AND (prosecdef OR provolatile <> 's')) THEN
    RAISE EXCEPTION 'Unexpected roster read model permissions' USING ERRCODE='42501';
  END IF;
END $postflight$;
NOTIFY pgrst, 'reload schema';
COMMIT;
