-- A client can read only the first name of their own active, verified trainer.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION public.pf_my_trainer_first_name() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT pg_catalog.substring(clean.name, '^[^[:space:]]+')
  FROM public.profiles client
  JOIN auth.users account ON account.id=client.id
    AND account.email_confirmed_at IS NOT NULL AND NOT account.is_anonymous
  JOIN public.clients assigned ON assigned.id=client.client_id
  JOIN public.profiles coach ON coach.id=assigned.coach_id AND coach.role='coach'
  JOIN auth.users trainer ON trainer.id=coach.id
  JOIN public.org_members member ON member.organization_id=assigned.organization_id
    AND member.user_id=coach.id AND member.deactivated_at IS NULL
  CROSS JOIN LATERAL (
    SELECT pg_catalog.regexp_replace(coach.display_name, '^[[:space:]]+|[[:space:]]+$', '', 'g') AS name
  ) clean
  WHERE client.id=auth.uid() AND client.role='client'
    AND private.pf_active_team_coach(coach.id)
    -- Older invitations seeded display_name with the login handle. Treat
    -- that ambiguous value as a missing name, even without an @ character.
    AND pg_catalog.lower(clean.name) <> pg_catalog.lower(pg_catalog.split_part(trainer.email, '@', 1))
    AND clean.name <> '' AND clean.name !~ '[@[:cntrl:]]'
    AND clean.name !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';
$$;
REVOKE ALL ON FUNCTION public.pf_my_trainer_first_name() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pf_my_trainer_first_name() TO authenticated;
NOTIFY pgrst, 'reload schema';
COMMIT;
