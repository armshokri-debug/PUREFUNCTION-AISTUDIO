-- Disposable only: inventory differences relative to the baseline SQL fixture.
DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='supabase_admin') THEN
  CREATE ROLE supabase_admin NOLOGIN;
END IF; END $$;
ALTER FUNCTION public.save_coach_workout_batch(jsonb) OWNER TO supabase_admin;
REVOKE ALL ON FUNCTION public.save_workout_results_secure(text,text,timestamptz,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_workout_results_secure(text,text,timestamptz,jsonb) TO authenticated;

CREATE TABLE private.coach_allowlist (email text PRIMARY KEY);
INSERT INTO private.coach_allowlist SELECT email FROM auth.users WHERE id IN
  (SELECT id FROM public.profiles WHERE role='coach');

CREATE TABLE public.referrals (id text PRIMARY KEY, referrer_client_id text REFERENCES public.clients(id));
CREATE TABLE public.exercises (id text PRIMARY KEY);
-- This placeholder exists only in the synthetic database to match the publication inventory.
CREATE TABLE public.messages (id text PRIMARY KEY);
CREATE PUBLICATION supabase_realtime FOR TABLE public.clients, public.workouts,
  public.coach_messages, public.exercises, public.messages, public.referrals;

CREATE SCHEMA realtime;
CREATE TABLE realtime.messages (topic text NOT NULL, extension text NOT NULL, event text NOT NULL, payload jsonb);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA realtime TO authenticated;
GRANT SELECT, INSERT ON realtime.messages TO authenticated;
CREATE POLICY unrelated_fixture_policy ON realtime.messages TO authenticated USING (true) WITH CHECK (true);
CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT current_setting('realtime.topic', true) $$;
CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean) RETURNS void LANGUAGE sql
  AS $$ INSERT INTO realtime.messages VALUES(topic, 'broadcast', event, payload) $$;
