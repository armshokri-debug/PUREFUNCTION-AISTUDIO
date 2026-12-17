-- Review-only additive workout attribution read contract. No data writes or policy changes.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF to_regprocedure('private.pf_can_read_client(text)') IS NULL
    OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='public' AND table_name='workouts'
      AND column_name IN ('author_id','updated_by','delivered_by'))<>3
    THEN RAISE EXCEPTION 'Workout attribution baseline unavailable' USING ERRCODE='55000'; END IF;
END $guard$;

-- The private helper resolves only actors already attached by server triggers
-- to an accessible workout. No arbitrary user lookup, email, UUID or roster.
CREATE FUNCTION private.pf_workout_coach_labels(p_client text, p_workouts text[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $fn$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id',w.id,'createdBy',author.label,'updatedBy',editor.label,'completedBy',deliverer.label
  ) ORDER BY w.id),'[]'::jsonb)
  FROM public.workouts w
  LEFT JOIN LATERAL (
    SELECT CASE WHEN private.basic_is_coach() THEN left(btrim(p.display_name),120)
      ELSE left(regexp_replace(btrim(p.display_name),'[[:space:]].*$',''),60) END AS label
    FROM public.profiles p JOIN auth.users u ON u.id=p.id
    WHERE p.id=w.author_id AND p.role IN ('coach','archived_coach','removed_coach')
      AND u.email_confirmed_at IS NOT NULL AND nullif(btrim(p.display_name),'') IS NOT NULL
      AND p.display_name !~ '[@:/[:cntrl:]0-9]'
  ) author ON true
  LEFT JOIN LATERAL (
    SELECT CASE WHEN private.basic_is_coach() THEN left(btrim(p.display_name),120)
      ELSE left(regexp_replace(btrim(p.display_name),'[[:space:]].*$',''),60) END AS label
    FROM public.profiles p JOIN auth.users u ON u.id=p.id
    WHERE p.id=w.updated_by AND p.role IN ('coach','archived_coach','removed_coach')
      AND u.email_confirmed_at IS NOT NULL AND nullif(btrim(p.display_name),'') IS NOT NULL
      AND p.display_name !~ '[@:/[:cntrl:]0-9]'
  ) editor ON true
  LEFT JOIN LATERAL (
    SELECT CASE WHEN private.basic_is_coach() THEN left(btrim(p.display_name),120)
      ELSE left(regexp_replace(btrim(p.display_name),'[[:space:]].*$',''),60) END AS label
    FROM public.profiles p JOIN auth.users u ON u.id=p.id
    WHERE p.id=w.delivered_by AND w.data->>'status'='completed'
      AND p.role IN ('coach','archived_coach','removed_coach')
      AND u.email_confirmed_at IS NOT NULL AND nullif(btrim(p.display_name),'') IS NOT NULL
      AND p.display_name !~ '[@:/[:cntrl:]0-9]'
  ) deliverer ON true
  WHERE auth.uid() IS NOT NULL AND private.pf_can_read_client(p_client)
    AND cardinality(p_workouts) BETWEEN 1 AND 100
    AND w.client_id=p_client AND w.id=ANY(p_workouts)
$fn$;

-- Keep the public API invoker-scoped and also require the normal row visibility.
CREATE FUNCTION public.pf_workout_coach_labels(p_client text,p_workouts text[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $fn$
  SELECT CASE WHEN auth.uid() IS NOT NULL AND cardinality(p_workouts) BETWEEN 1 AND 100
    AND EXISTS (SELECT FROM public.clients c WHERE c.id=p_client)
    THEN private.pf_workout_coach_labels(p_client,ARRAY(
      SELECT w.id FROM public.workouts w WHERE w.client_id=p_client AND w.id=ANY(p_workouts)
    )) ELSE '[]'::jsonb END
$fn$;
REVOKE ALL ON FUNCTION private.pf_workout_coach_labels(text,text[]),
  public.pf_workout_coach_labels(text,text[]) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION private.pf_workout_coach_labels(text,text[]),
  public.pf_workout_coach_labels(text,text[]) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
