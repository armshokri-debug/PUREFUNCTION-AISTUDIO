-- Roster read model: additive, read-only RPCs for the Phase 1 scoped read path.
--
-- SECURITY INVOKER on purpose. Every row these functions return is a row the
-- caller's row-level-security policies already allow on a direct SELECT, so
-- they cannot widen anyone's view: coach, shared contributor, athlete and anon
-- see exactly what the tables show them. The acceptance test asserts that
-- parity per role. No privilege is granted, no policy changes, no data moves.
--
-- The two RPCs:
--   pf_roster_summaries()      one bounded summary row per RLS-visible client;
--                              no workout documents, no assessment payloads;
--                              aggregate dates computed inside the database
--                              over the existing (client_id, date) index.
--   pf_client_workouts(...)    one client's history, newest first, keyset by
--                              date (unique (client_id, date) makes the date a
--                              sufficient cursor), hard-capped page size.
--
-- The summary scans are bounded: min/max dates use the index; the pain and
-- missed scans look only at the recent 28-day window, matching the attention
-- rules' recency. The win is transport: N small summaries instead of the full
-- workout documents of the whole roster. Application cutover is a separate
-- reviewed step; until then the app keeps its proven complete-load path.
--
-- Idempotent by design (CREATE OR REPLACE): rehearsal and re-application are
-- safe, unlike the data-changing collaboration release.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='clients' AND rowsecurity)
    OR NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='workouts' AND rowsecurity)
    OR to_regclass('public.workouts_client_date_idx') IS NULL
    OR to_regprocedure('public.pf_client_workouts(text,date,int)') IS NOT NULL THEN
    RAISE EXCEPTION 'Core roster schema not found, or read model already present' USING ERRCODE='55000';
  END IF;
END $preflight$;

CREATE FUNCTION public.pf_roster_summaries() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(summary ORDER BY summary->>'id'), '[]'::jsonb)
  FROM (
    SELECT jsonb_build_object(
      'id', c.id,
      'email', c.email,
      'updatedAt', c.updated_at,
      'name', c.data->>'name',
      'avatarId', c.data->>'avatarId',
      'photoUrl', c.data->>'photoUrl',
      'archived', coalesce((c.data->>'archived')::boolean, false),
      'invitedAt', c.data->>'invitedAt',
      'phaseNumber', (c.data->>'phaseNumber')::int,
      'phaseName', c.data->>'phaseName',
      'currentWeek', (c.data->>'currentWeek')::int,
      'adherenceCompleted', (c.data->>'adherenceCompleted')::int,
      'adherenceTotal', (c.data->>'adherenceTotal')::int,
      'nextAssessmentDays', (c.data->>'nextAssessmentDays')::int,
      'lastAssessmentDate', (SELECT max(value->>'date') FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(c.data->'assessments') = 'array' THEN c.data->'assessments' ELSE '[]'::jsonb END)
        WHERE jsonb_typeof(value->'date') = 'string'),
      'lastSessionDate', w.last_session,
      'nextDueDate', w.next_due,
      'lastPainDate', w.last_pain,
      'lastMissedDate', w.last_missed
    ) AS summary
    FROM public.clients c
    LEFT JOIN LATERAL (
      SELECT
        max(date) AS last_session,
        min(date) FILTER (WHERE date >= CURRENT_DATE AND data->>'status' = 'planned') AS next_due,
        max(date) FILTER (WHERE date >= CURRENT_DATE - 28 AND data->>'status' = 'missed') AS last_missed,
        max(date) FILTER (WHERE date >= CURRENT_DATE - 28 AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(data->'blocks') = 'array' THEN data->'blocks' ELSE '[]'::jsonb END) AS b
          WHERE coalesce((b->>'pain')::boolean, false)
        )) AS last_pain
      FROM public.workouts
      WHERE client_id = c.id
    ) w ON true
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

REVOKE ALL ON FUNCTION public.pf_roster_summaries(),
  public.pf_client_workouts(text, date, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pf_roster_summaries(),
  public.pf_client_workouts(text, date, int) TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
