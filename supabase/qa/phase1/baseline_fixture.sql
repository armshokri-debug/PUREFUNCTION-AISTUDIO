-- Isolated baseline fixture for the Phase 1 proposal. Synthetic only: no real
-- account, no production row, no credential. It mirrors the verified Production
-- catalog, which is already coach-scoped (not coach-wide).
create schema if not exists auth;
create schema if not exists private;

do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;

create table auth.users (
  id uuid primary key,
  email text,
  email_confirmed_at timestamptz,
  is_anonymous boolean not null default false
);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

create table private.settings (key text primary key, value text not null);
insert into private.settings values ('coach_email', 'head@qa.invalid');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('coach','client','archived_coach','removed_coach')),
  display_name text not null default '',
  client_id text
);

create table public.clients (
  id text primary key,
  email text not null default '',
  coach_id uuid not null references auth.users(id),
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table public.workouts (
  id text primary key,
  client_id text not null references public.clients(id) on delete cascade,
  date date not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  unique (client_id, date)
);

create table public.program_templates (
  id text primary key,
  owner_id uuid not null references auth.users(id),
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.coach_notes_secure (
  id text primary key,
  client_id text not null references public.clients(id) on delete cascade,
  date date not null,
  text text not null,
  shared boolean not null default false,
  pinned boolean not null default false
);

create table public.coach_messages (
  id text primary key,
  client_id text not null references public.clients(id) on delete cascade,
  from_coach boolean not null default true,
  body text not null
);

-- The verified assignment table already exists in Production.
create table public.coach_client_assignments (
  coach_id uuid not null references public.profiles(id) on delete cascade,
  client_id text not null references public.clients(id) on delete cascade,
  primary key (coach_id, client_id)
);

create unique index basic_one_coach_per_client on public.coach_client_assignments (client_id);

create function private.is_coach() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'coach');
$$;

create function private.basic_is_coach() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'coach');
$$;

create function private.has_profile() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role in ('coach','client'));
$$;

create function private.my_client_id() returns text
language sql stable security definer set search_path = '' as $$
  select client_id from public.profiles where id = auth.uid() and role = 'client';
$$;

CREATE OR REPLACE FUNCTION private.can_manage_client(p_client_id text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.clients c WHERE c.id=p_client_id AND c.coach_id=auth.uid()
  );
$function$;
CREATE OR REPLACE FUNCTION private.is_valid_program_template_data(p_row_id text, p_data jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
DECLARE
  v_scope text;
  v_max_days numeric;
  v_day jsonb;
  v_offset numeric;
  v_workout jsonb;
  v_status text;
  v_duration numeric;
  v_session_rpe numeric;
  v_block jsonb;
  v_sets numeric;
  v_load numeric;
  v_rest numeric;
  v_reps_num numeric;
  v_rpe numeric;
  v_set jsonb;
  v_set_num numeric;
  v_kg numeric;
  v_reps numeric;
BEGIN
  IF p_row_id IS NULL OR length(btrim(p_row_id)) = 0 THEN
    RETURN false;
  END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  -- Required template id (non-empty string matching row id)
  IF NOT (p_data ? 'id') OR jsonb_typeof(p_data->'id') IS DISTINCT FROM 'string' THEN
    RETURN false;
  END IF;
  IF (p_data->>'id') IS DISTINCT FROM p_row_id THEN
    RETURN false;
  END IF;

  -- Required template name (non-empty string)
  IF NOT (p_data ? 'name') OR jsonb_typeof(p_data->'name') IS DISTINCT FROM 'string' THEN
    RETURN false;
  END IF;
  IF COALESCE(length(btrim(p_data->>'name')), 0) = 0 THEN
    RETURN false;
  END IF;

  -- Required scope ('week' or 'program')
  IF NOT (p_data ? 'scope') OR jsonb_typeof(p_data->'scope') IS DISTINCT FROM 'string' THEN
    RETURN false;
  END IF;
  v_scope := p_data->>'scope';
  IF COALESCE(v_scope IN ('week', 'program'), false) IS DISTINCT FROM true THEN
    RETURN false;
  END IF;
  v_max_days := CASE WHEN v_scope = 'week' THEN 7 ELSE 84 END;

  -- Required createdAt timestamp string
  IF NOT (p_data ? 'createdAt') OR jsonb_typeof(p_data->'createdAt') IS DISTINCT FROM 'string' THEN
    RETURN false;
  END IF;
  IF COALESCE(length(btrim(p_data->>'createdAt')), 0) = 0 THEN
    RETURN false;
  END IF;

  -- Required days array
  IF NOT (p_data ? 'days') OR jsonb_typeof(p_data->'days') IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;

  FOR v_day IN SELECT value FROM jsonb_array_elements(p_data->'days')
  LOOP
    IF v_day IS NULL OR jsonb_typeof(v_day) IS DISTINCT FROM 'object' THEN
      RETURN false;
    END IF;

    -- Required day offset: integer in [0, v_max_days), preserving 0
    IF NOT (v_day ? 'offset') OR jsonb_typeof(v_day->'offset') IS DISTINCT FROM 'number' THEN
      RETURN false;
    END IF;
    v_offset := (v_day->>'offset')::numeric;
    IF v_offset IS NULL OR v_offset <> trunc(v_offset) OR v_offset < 0 OR v_offset >= v_max_days THEN
      RETURN false;
    END IF;

    -- Required workout object
    IF NOT (v_day ? 'workout') THEN
      RETURN false;
    END IF;
    v_workout := v_day->'workout';
    IF v_workout IS NULL OR jsonb_typeof(v_workout) IS DISTINCT FROM 'object' THEN
      RETURN false;
    END IF;

    IF NOT (v_workout ? 'id') OR jsonb_typeof(v_workout->'id') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;
    IF COALESCE(length(btrim(v_workout->>'id')), 0) = 0 THEN
      RETURN false;
    END IF;

    IF NOT (v_workout ? 'date') OR jsonb_typeof(v_workout->'date') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;
    IF COALESCE(length(btrim(v_workout->>'date')), 0) = 0 THEN
      RETURN false;
    END IF;

    IF NOT (v_workout ? 'title') OR jsonb_typeof(v_workout->'title') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    IF v_workout ? 'focus' AND jsonb_typeof(v_workout->'focus') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    IF v_workout ? 'coachNotes' AND jsonb_typeof(v_workout->'coachNotes') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    IF v_workout ? 'durationMin' THEN
      IF jsonb_typeof(v_workout->'durationMin') IS DISTINCT FROM 'number' THEN
        RETURN false;
      END IF;
      v_duration := (v_workout->>'durationMin')::numeric;
      IF v_duration IS NULL OR v_duration < 0 THEN
        RETURN false;
      END IF;
    END IF;

    IF v_workout ? 'completedAt' AND jsonb_typeof(v_workout->'completedAt') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    IF v_workout ? 'sessionRpe' THEN
      IF jsonb_typeof(v_workout->'sessionRpe') IS DISTINCT FROM 'number' THEN
        RETURN false;
      END IF;
      v_session_rpe := (v_workout->>'sessionRpe')::numeric;
      IF v_session_rpe IS NULL OR v_session_rpe < 0 THEN
        RETURN false;
      END IF;
    END IF;

    IF v_workout ? 'clientFeedback' AND jsonb_typeof(v_workout->'clientFeedback') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;

    IF NOT (v_workout ? 'status') OR jsonb_typeof(v_workout->'status') IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;
    v_status := v_workout->>'status';
    IF COALESCE(v_status IN ('planned', 'completed', 'missed'), false) IS DISTINCT FROM true THEN
      RETURN false;
    END IF;

    IF NOT (v_workout ? 'blocks') OR jsonb_typeof(v_workout->'blocks') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;

    FOR v_block IN SELECT value FROM jsonb_array_elements(v_workout->'blocks')
    LOOP
      IF v_block IS NULL OR jsonb_typeof(v_block) IS DISTINCT FROM 'object' THEN
        RETURN false;
      END IF;

      IF NOT (v_block ? 'id') OR jsonb_typeof(v_block->'id') IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;
      IF COALESCE(length(btrim(v_block->>'id')), 0) = 0 THEN
        RETURN false;
      END IF;

      IF v_block ? 'exerciseId' THEN
        IF jsonb_typeof(v_block->'exerciseId') IS DISTINCT FROM 'string' THEN
          RETURN false;
        END IF;
        IF COALESCE(length(btrim(v_block->>'exerciseId')), 0) = 0 THEN
          RETURN false;
        END IF;
      END IF;

      IF NOT (v_block ? 'name') OR jsonb_typeof(v_block->'name') IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;
      IF COALESCE(length(btrim(v_block->>'name')), 0) = 0 THEN
        RETURN false;
      END IF;

      IF v_block ? 'supersetWithPrevious'
        AND jsonb_typeof(v_block->'supersetWithPrevious') IS DISTINCT FROM 'boolean'
      THEN
        RETURN false;
      END IF;

      IF v_block ? 'sets' THEN
        IF jsonb_typeof(v_block->'sets') IS DISTINCT FROM 'number' THEN
          RETURN false;
        END IF;
        v_sets := (v_block->>'sets')::numeric;
        IF v_sets IS NULL OR v_sets <> trunc(v_sets) OR v_sets < 0 THEN
          RETURN false;
        END IF;
      END IF;

      IF v_block ? 'reps' THEN
        IF COALESCE(jsonb_typeof(v_block->'reps') IN ('string', 'number'), false) IS DISTINCT FROM true THEN
          RETURN false;
        END IF;
        IF jsonb_typeof(v_block->'reps') = 'number' THEN
          v_reps_num := (v_block->>'reps')::numeric;
          IF v_reps_num IS NULL OR v_reps_num < 0 THEN
            RETURN false;
          END IF;
        END IF;
      END IF;

      IF v_block ? 'loadKg' THEN
        IF jsonb_typeof(v_block->'loadKg') IS DISTINCT FROM 'number' THEN
          RETURN false;
        END IF;
        v_load := (v_block->>'loadKg')::numeric;
        IF v_load IS NULL OR v_load < 0 THEN
          RETURN false;
        END IF;
      END IF;

      IF v_block ? 'restSec' THEN
        IF jsonb_typeof(v_block->'restSec') IS DISTINCT FROM 'number' THEN
          RETURN false;
        END IF;
        v_rest := (v_block->>'restSec')::numeric;
        IF v_rest IS NULL OR v_rest < 0 THEN
          RETURN false;
        END IF;
      END IF;

      IF v_block ? 'notes' AND jsonb_typeof(v_block->'notes') IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;

      IF v_block ? 'rpe' THEN
        IF jsonb_typeof(v_block->'rpe') IS DISTINCT FROM 'number' THEN
          RETURN false;
        END IF;
        v_rpe := (v_block->>'rpe')::numeric;
        IF v_rpe IS NULL OR v_rpe < 0 THEN
          RETURN false;
        END IF;
      END IF;

      IF v_block ? 'pain' AND jsonb_typeof(v_block->'pain') IS DISTINCT FROM 'boolean' THEN
        RETURN false;
      END IF;

      IF v_block ? 'clientNote' AND jsonb_typeof(v_block->'clientNote') IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;

      IF NOT (v_block ? 'loggedSets') OR jsonb_typeof(v_block->'loggedSets') IS DISTINCT FROM 'array' THEN
        RETURN false;
      END IF;

      FOR v_set IN SELECT value FROM jsonb_array_elements(v_block->'loggedSets')
      LOOP
        IF v_set IS NULL OR jsonb_typeof(v_set) IS DISTINCT FROM 'object' THEN
          RETURN false;
        END IF;

        IF NOT (v_set ? 'setNumber') OR jsonb_typeof(v_set->'setNumber') IS DISTINCT FROM 'number' THEN
          RETURN false;
        END IF;
        v_set_num := (v_set->>'setNumber')::numeric;
        IF v_set_num IS NULL OR v_set_num <> trunc(v_set_num) OR v_set_num < 0 THEN
          RETURN false;
        END IF;

        IF NOT (v_set ? 'completed') OR jsonb_typeof(v_set->'completed') IS DISTINCT FROM 'boolean' THEN
          RETURN false;
        END IF;

        IF NOT (v_set ? 'kg')
          OR COALESCE(jsonb_typeof(v_set->'kg') IN ('number', 'null'), false) IS DISTINCT FROM true
        THEN
          RETURN false;
        END IF;
        IF jsonb_typeof(v_set->'kg') = 'number' THEN
          v_kg := (v_set->>'kg')::numeric;
          IF v_kg IS NULL OR v_kg < 0 THEN
            RETURN false;
          END IF;
        END IF;

        IF NOT (v_set ? 'reps')
          OR COALESCE(jsonb_typeof(v_set->'reps') IN ('number', 'null'), false) IS DISTINCT FROM true
        THEN
          RETURN false;
        END IF;
        IF jsonb_typeof(v_set->'reps') = 'number' THEN
          v_reps := (v_set->>'reps')::numeric;
          IF v_reps IS NULL OR v_reps < 0 THEN
            RETURN false;
          END IF;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  RETURN true;
END;
$function$;
CREATE OR REPLACE FUNCTION public.pf_update_program_template(p_id text, p_data jsonb, p_expected_data jsonb)
 RETURNS program_templates
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_caller_id uuid := auth.uid();
  v_existing public.program_templates%ROWTYPE;
  v_updated public.program_templates%ROWTYPE;
BEGIN
  IF v_caller_id IS NULL OR NOT private.is_coach() THEN
    RAISE EXCEPTION 'Verified coach required'
      USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR length(btrim(p_id)) = 0 THEN
    RAISE EXCEPTION 'Template id is required'
      USING ERRCODE = '22023';
  END IF;
  IF p_expected_data IS NULL OR jsonb_typeof(p_expected_data) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Concurrency precondition (p_expected_data) is required'
      USING ERRCODE = '22023';
  END IF;
  IF NOT private.is_valid_program_template_data(p_id, p_data) THEN
    RAISE EXCEPTION 'Invalid program template payload'
      USING ERRCODE = '22023';
  END IF;

  -- Lock only the row owned by the authenticated coach.
  SELECT *
  INTO v_existing
  FROM public.program_templates
  WHERE id = p_id
    AND owner_id = v_caller_id
  FOR UPDATE;

  IF NOT FOUND OR v_existing.owner_id IS DISTINCT FROM v_caller_id THEN
    RAISE EXCEPTION 'Program template not found or access denied'
      USING ERRCODE = '42501';
  END IF;

  IF v_existing.data IS DISTINCT FROM p_expected_data THEN
    RAISE EXCEPTION 'Program template was modified elsewhere; reload before saving'
      USING ERRCODE = 'PT409';
  END IF;

  UPDATE public.program_templates
  SET data = p_data
  WHERE id = p_id
    AND owner_id = v_caller_id
    AND created_at = v_existing.created_at
    AND data IS NOT DISTINCT FROM p_expected_data
  RETURNING *
  INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Program template was modified elsewhere; reload before saving'
      USING ERRCODE = 'PT409';
  END IF;

  RETURN v_updated;
END;
$function$;
CREATE OR REPLACE FUNCTION public.save_workout_results_secure(p_workout_id text, p_client_id text, p_expected_version timestamp with time zone, p_results jsonb)
 RETURNS TABLE(updated_version timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE w public.workouts%ROWTYPE; b jsonb; patch jsonb; next_blocks jsonb := '[]'::jsonb;
        touched jsonb := '[]'::jsonb; current_ids text[]; wanted_ids text[];
BEGIN
 IF auth.uid() IS NULL OR p_client_id IS DISTINCT FROM private.my_client_id() THEN
  RAISE EXCEPTION 'Not your client' USING ERRCODE='42501'; END IF;
 SELECT * INTO w FROM public.workouts WHERE id=p_workout_id AND client_id=p_client_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Workout not found' USING ERRCODE='42501'; END IF;
 IF w.updated_at IS DISTINCT FROM p_expected_version THEN
  RAISE SQLSTATE 'PT409' USING MESSAGE='VERSION_CONFLICT'; END IF;
 IF jsonb_typeof(p_results) IS DISTINCT FROM 'object' OR
    (p_results - 'blocks' - 'status' - 'completedAt' - 'sessionRpe' - 'clientFeedback') <> '{}'::jsonb THEN
   RAISE EXCEPTION 'Invalid result fields' USING ERRCODE='42501'; END IF;
 IF NOT (p_results ? 'status') OR NOT (p_results ? 'blocks') THEN
   RAISE EXCEPTION 'Missing required results' USING ERRCODE='22023'; END IF;
 IF (p_results ? 'clientFeedback') AND p_results->'clientFeedback' <> 'null'::jsonb AND
   (jsonb_typeof(p_results->'clientFeedback') IS DISTINCT FROM 'string' OR
    length(p_results->>'clientFeedback') > 4000) THEN
   RAISE EXCEPTION 'Invalid feedback' USING ERRCODE='22023'; END IF;
 IF (p_results ? 'completedAt') AND p_results->'completedAt' <> 'null'::jsonb AND
    jsonb_typeof(p_results->'completedAt') IS DISTINCT FROM 'string' THEN
   RAISE EXCEPTION 'Invalid completion date' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_results->'blocks') IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'Blocks must be an array' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(p_results->'status') IS DISTINCT FROM 'string' OR (p_results->>'status') NOT IN ('planned','completed','missed') THEN
   RAISE EXCEPTION 'Invalid status' USING ERRCODE='22023'; END IF;
 IF (p_results ? 'sessionRpe') AND p_results->'sessionRpe' <> 'null'::jsonb AND
    (jsonb_typeof(p_results->'sessionRpe') <> 'number' OR (p_results->>'sessionRpe')::numeric NOT BETWEEN 1 AND 10) THEN
   RAISE EXCEPTION 'Invalid RPE' USING ERRCODE='22023'; END IF;
 SELECT array_agg(e->>'id' ORDER BY e->>'id') INTO current_ids FROM jsonb_array_elements(w.data->'blocks') e;
 SELECT array_agg(e->>'id' ORDER BY e->>'id') INTO wanted_ids FROM jsonb_array_elements(p_results->'blocks') e;
 IF current_ids IS DISTINCT FROM wanted_ids THEN
   RAISE EXCEPTION 'Block ids mismatch' USING ERRCODE='42501'; END IF;
 FOR b IN SELECT value FROM jsonb_array_elements(w.data->'blocks') LOOP
   SELECT value INTO patch FROM jsonb_array_elements(p_results->'blocks') WHERE value->>'id'=b->>'id';
   IF jsonb_typeof(patch) <> 'object' OR
      (patch - 'id' - 'loggedSets' - 'rpe' - 'pain' - 'clientNote') <> '{}'::jsonb THEN
     RAISE EXCEPTION 'Only client result fields allowed' USING ERRCODE='42501'; END IF;
   IF NOT (patch ? 'loggedSets') OR jsonb_typeof(patch->'loggedSets') <> 'array' OR
     jsonb_array_length(patch->'loggedSets') <> jsonb_array_length(b->'loggedSets') THEN
     RAISE EXCEPTION 'Set shape changed' USING ERRCODE='42501'; END IF;
   -- Reject duplicate or omitted set numbers, including repeated valid numbers.
   IF (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
      IS DISTINCT FROM
      (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(b->'loggedSets') s)
      OR (SELECT count(DISTINCT s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
         <> jsonb_array_length(patch->'loggedSets') THEN
     RAISE EXCEPTION 'Set numbers must match prescription exactly' USING ERRCODE='22023';
   END IF;
   -- All prescribed set numbers must match, and each set has only the logging fields.
   IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(patch->'loggedSets') s
    WHERE (s.value - 'setNumber' - 'kg' - 'reps' - 'completed') <> '{}'::jsonb
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(b->'loggedSets') orig
                      WHERE orig->'setNumber'=s.value->'setNumber')
   ) THEN RAISE EXCEPTION 'Invalid set result' USING ERRCODE='42501'; END IF;
   IF EXISTS (
     SELECT 1 FROM jsonb_array_elements(patch->'loggedSets') item
     WHERE NOT (item.value ? 'setNumber') OR NOT (item.value ? 'kg') OR
           NOT (item.value ? 'reps') OR NOT (item.value ? 'completed') OR
           jsonb_typeof(item.value->'completed') IS DISTINCT FROM 'boolean'
       OR jsonb_typeof(item.value->'setNumber') IS DISTINCT FROM 'number'
       OR (item.value->'kg' <> 'null'::jsonb AND
          (jsonb_typeof(item.value->'kg') IS DISTINCT FROM 'number' OR
           (item.value->>'kg')::numeric NOT BETWEEN 0 AND 100000))
       OR (item.value->'reps' <> 'null'::jsonb AND
          (jsonb_typeof(item.value->'reps') IS DISTINCT FROM 'number' OR
           (item.value->>'reps')::numeric NOT BETWEEN 0 AND 100000))
   ) THEN RAISE EXCEPTION 'Invalid result values' USING ERRCODE='22023'; END IF;
   IF (patch ? 'rpe') AND patch->'rpe' <> 'null'::jsonb AND
      (jsonb_typeof(patch->'rpe') IS DISTINCT FROM 'number' OR
       (patch->>'rpe')::numeric NOT BETWEEN 0 AND 10) THEN
     RAISE EXCEPTION 'Invalid exercise RPE' USING ERRCODE='22023'; END IF;
   IF (patch ? 'clientNote') AND patch->'clientNote' <> 'null'::jsonb AND
      (jsonb_typeof(patch->'clientNote') IS DISTINCT FROM 'string' OR
       length(patch->>'clientNote') > 4000) THEN
     RAISE EXCEPTION 'Invalid client note' USING ERRCODE='22023'; END IF;
   IF (patch ? 'pain') AND jsonb_typeof(patch->'pain') IS DISTINCT FROM 'boolean' THEN
     RAISE EXCEPTION 'Invalid pain field' USING ERRCODE='22023'; END IF;
   b := (b - 'loggedSets' - 'rpe' - 'pain' - 'clientNote') ||
      (patch - 'id');
   next_blocks := next_blocks || jsonb_build_array(b);
 END LOOP;
 UPDATE public.workouts SET data = (w.data - 'blocks' - 'status' - 'completedAt' - 'sessionRpe' - 'clientFeedback') ||
   (p_results - 'blocks') || jsonb_build_object('blocks',next_blocks), updated_at=clock_timestamp()
 WHERE id=w.id RETURNING updated_at INTO updated_version;
 RETURN NEXT;
END;
$function$;
CREATE OR REPLACE FUNCTION private.assign_new_client()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF new.coach_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Client owner mismatch' USING ERRCODE='42501';
  END IF;
  INSERT INTO public.coach_client_assignments(coach_id,client_id)
    VALUES(new.coach_id,new.id);
  RETURN new;
END;$function$;

alter table public.profiles enable row level security;
alter table public.clients enable row level security;
alter table public.workouts enable row level security;
alter table public.program_templates enable row level security;
alter table public.coach_notes_secure enable row level security;
alter table public.coach_client_assignments enable row level security;
alter table public.coach_messages enable row level security;

create policy "profiles read" on public.profiles for select to authenticated
  using (id = (select auth.uid()) or (select private.is_coach()));

-- Policy names and expressions from approved read-only pg_policies evidence.
CREATE POLICY "notes coach delete" ON public.coach_notes_secure AS PERMISSIVE FOR DELETE TO authenticated USING (private.can_manage_client(client_id));
CREATE POLICY "notes coach insert" ON public.coach_notes_secure AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (private.can_manage_client(client_id));
CREATE POLICY "notes coach update" ON public.coach_notes_secure AS PERMISSIVE FOR UPDATE TO authenticated USING (private.can_manage_client(client_id)) WITH CHECK (private.can_manage_client(client_id));
CREATE POLICY "notes scoped read" ON public.coach_notes_secure AS PERMISSIVE FOR SELECT TO authenticated USING ((private.can_manage_client(client_id) OR (shared AND (client_id = private.my_client_id()))));
CREATE POLICY "clients coach insert" ON public.clients AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((( SELECT private.basic_is_coach() AS basic_is_coach) AND (coach_id = ( SELECT auth.uid() AS uid))));
CREATE POLICY "clients scoped delete" ON public.clients AS PERMISSIVE FOR DELETE TO authenticated USING (private.can_manage_client(id));
CREATE POLICY "clients scoped read" ON public.clients AS PERMISSIVE FOR SELECT TO authenticated USING (((( SELECT private.basic_is_coach() AS basic_is_coach) AND (coach_id = ( SELECT auth.uid() AS uid))) OR (id = ( SELECT private.my_client_id() AS my_client_id))));
CREATE POLICY "clients scoped update" ON public.clients AS PERMISSIVE FOR UPDATE TO authenticated USING ((private.can_manage_client(id) OR (id = private.my_client_id()))) WITH CHECK ((private.can_manage_client(id) OR (id = private.my_client_id())));
CREATE POLICY "workouts coach delete" ON public.workouts AS PERMISSIVE FOR DELETE TO authenticated USING (private.can_manage_client(client_id));
CREATE POLICY "workouts coach insert" ON public.workouts AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (private.can_manage_client(client_id));
CREATE POLICY "workouts coach update" ON public.workouts AS PERMISSIVE FOR UPDATE TO authenticated USING (private.can_manage_client(client_id)) WITH CHECK (private.can_manage_client(client_id));
CREATE POLICY "workouts scoped read" ON public.workouts AS PERMISSIVE FOR SELECT TO authenticated USING (((( SELECT private.basic_is_coach() AS basic_is_coach) AND (client_id IN ( SELECT c.id
   FROM clients c
  WHERE (c.coach_id = ( SELECT auth.uid() AS uid))))) OR (client_id = ( SELECT private.my_client_id() AS my_client_id))));
CREATE POLICY "assignment own read" ON public.coach_client_assignments AS PERMISSIVE FOR SELECT TO authenticated USING ((coach_id = ( SELECT auth.uid() AS uid)));
CREATE POLICY "coach messages scoped insert" ON public.coach_messages AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (((private.can_manage_client(client_id) AND from_coach) OR ((client_id = private.my_client_id()) AND (NOT from_coach))));
CREATE POLICY "coach messages scoped read" ON public.coach_messages AS PERMISSIVE FOR SELECT TO authenticated USING ((private.can_manage_client(client_id) OR (client_id = private.my_client_id())));
CREATE POLICY "coach messages scoped update" ON public.coach_messages AS PERMISSIVE FOR UPDATE TO authenticated USING (((private.can_manage_client(client_id) AND (NOT from_coach)) OR ((client_id = private.my_client_id()) AND from_coach))) WITH CHECK (((private.can_manage_client(client_id) AND (NOT from_coach)) OR ((client_id = private.my_client_id()) AND from_coach)));
CREATE POLICY "coach templates delete" ON public.program_templates AS PERMISSIVE FOR DELETE TO authenticated USING ((( SELECT private.is_coach() AS is_coach) AND (owner_id = ( SELECT auth.uid() AS uid))));
CREATE POLICY "coach templates deny direct update" ON public.program_templates AS PERMISSIVE FOR UPDATE TO authenticated USING (false) WITH CHECK (false);
CREATE POLICY "coach templates insert" ON public.program_templates AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_coach() AS is_coach) AND (owner_id = ( SELECT auth.uid() AS uid))));
CREATE POLICY "coach templates read" ON public.program_templates AS PERMISSIVE FOR SELECT TO authenticated USING ((( SELECT private.is_coach() AS is_coach) AND (owner_id = ( SELECT auth.uid() AS uid))));

grant usage on schema public, private, auth to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on function private.is_coach(), private.basic_is_coach(), private.has_profile(),
  private.my_client_id(), private.can_manage_client(text) to authenticated;

-- Synthetic identities and records only.
insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000000001', 'head@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000002', 'trainer.a@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000003', 'trainer.b@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000004', 'client.a@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000005', 'client.b@qa.invalid', now());

insert into public.profiles (id, role, display_name, client_id) values
  ('00000000-0000-4000-8000-000000000001', 'coach', 'Head', null),
  ('00000000-0000-4000-8000-000000000002', 'coach', 'Trainer A', null),
  ('00000000-0000-4000-8000-000000000003', 'coach', 'Trainer B', null),
  ('00000000-0000-4000-8000-000000000004', 'client', 'Client A', 'client-a'),
  ('00000000-0000-4000-8000-000000000005', 'client', 'Client B', 'client-b');

insert into public.clients (id, email, coach_id, data) values
  ('client-a', 'client.a@qa.invalid', '00000000-0000-4000-8000-000000000002', '{"name":"Synthetic A"}'::jsonb),
  ('client-b', 'client.b@qa.invalid', '00000000-0000-4000-8000-000000000003', '{"name":"Synthetic B"}'::jsonb);

insert into public.coach_client_assignments (coach_id, client_id) values
  ('00000000-0000-4000-8000-000000000002', 'client-a'),
  ('00000000-0000-4000-8000-000000000003', 'client-b');

insert into public.workouts (id, client_id, date, data) values
  ('wo-a-1', 'client-a', '2026-12-01', '{"status":"planned","title":"Synthetic"}'::jsonb),
  ('wo-b-1', 'client-b', '2026-12-01', '{"status":"planned","title":"Synthetic"}'::jsonb);

insert into public.program_templates (id, owner_id, data) values
  ('tpl-a', '00000000-0000-4000-8000-000000000002', '{"name":"Synthetic template"}'::jsonb);

insert into public.coach_notes_secure (id, client_id, date, text) values
  ('note-a', 'client-a', '2026-12-01', 'Synthetic note');

CREATE TRIGGER t8b_assign_new_client AFTER INSERT ON public.clients
FOR EACH ROW EXECUTE FUNCTION private.assign_new_client();

CREATE SCHEMA storage;
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner_id text, owner uuid);
CREATE FUNCTION storage.foldername(text) RETURNS text[] LANGUAGE sql IMMUTABLE AS
$$ SELECT (string_to_array($1, '/'))[1:cardinality(string_to_array($1, '/'))-1] $$;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA storage TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
CREATE POLICY "client videos scoped delete" ON storage.objects AS PERMISSIVE FOR DELETE TO authenticated USING (((bucket_id = 'client-videos'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "client videos scoped read" ON storage.objects AS PERMISSIVE FOR SELECT TO authenticated USING (((bucket_id = 'client-videos'::text) AND (private.can_manage_client((storage.foldername(name))[1]) OR ((storage.foldername(name))[1] = private.my_client_id()))));
CREATE POLICY "client videos scoped update" ON storage.objects AS PERMISSIVE FOR UPDATE TO authenticated USING (((bucket_id = 'client-videos'::text) AND private.can_manage_client((storage.foldername(name))[1]))) WITH CHECK (((bucket_id = 'client-videos'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "client videos scoped upload" ON storage.objects AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (((bucket_id = 'client-videos'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "inbody scoped delete" ON storage.objects AS PERMISSIVE FOR DELETE TO authenticated USING (((bucket_id = 'inbody-printouts'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "inbody scoped read" ON storage.objects AS PERMISSIVE FOR SELECT TO authenticated USING (((bucket_id = 'inbody-printouts'::text) AND (private.can_manage_client((storage.foldername(name))[1]) OR ((storage.foldername(name))[1] = private.my_client_id()))));
CREATE POLICY "inbody scoped update" ON storage.objects AS PERMISSIVE FOR UPDATE TO authenticated USING (((bucket_id = 'inbody-printouts'::text) AND private.can_manage_client((storage.foldername(name))[1]))) WITH CHECK (((bucket_id = 'inbody-printouts'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "inbody scoped upload" ON storage.objects AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (((bucket_id = 'inbody-printouts'::text) AND private.can_manage_client((storage.foldername(name))[1])));
CREATE POLICY "message media scoped read" ON storage.objects AS PERMISSIVE FOR SELECT TO authenticated USING (((bucket_id = 'message-media'::text) AND (private.can_manage_client((storage.foldername(name))[1]) OR ((storage.foldername(name))[1] = private.my_client_id()))));
CREATE POLICY "message media scoped upload" ON storage.objects AS PERMISSIVE FOR INSERT TO authenticated WITH CHECK (((bucket_id = 'message-media'::text) AND (private.can_manage_client((storage.foldername(name))[1]) OR ((storage.foldername(name))[1] = private.my_client_id()))));

CREATE TABLE private.client_deletion_jobs (client_id text);
CREATE TABLE private.client_deletion_leases (client_id text, expires_at timestamptz);
CREATE TABLE private.coach_team_audit (actor_id uuid, action text, subject_id uuid, client_id text, previous_owner_id uuid);
CREATE FUNCTION public.pf_head_coach() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=''
AS $$ SELECT EXISTS (SELECT 1 FROM private.settings s JOIN auth.users u ON u.email=s.value
  WHERE s.key='coach_email' AND u.id=auth.uid()) $$;
CREATE FUNCTION private.pf_active_team_coach(uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=''
AS $$ SELECT EXISTS (SELECT 1 FROM public.profiles WHERE id=$1 AND role='coach') $$;
CREATE OR REPLACE FUNCTION public.pf_transfer_team_client(p_client_id text, p_expected_coach_id uuid, p_new_coach_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE current_owner uuid;
BEGIN
 IF NOT public.pf_head_coach() OR NOT private.basic_is_coach() THEN RAISE EXCEPTION 'Head coach only' USING ERRCODE='42501'; END IF;
 IF p_expected_coach_id IS NULL OR p_new_coach_id IS NULL OR p_expected_coach_id=p_new_coach_id THEN RAISE EXCEPTION 'Choose a different active coach' USING ERRCODE='22023'; END IF;
 -- Same lock order as archive: team lifecycle then client, then deletion lease.
 PERFORM pg_advisory_xact_lock(hashtextextended('pf:team-lifecycle',0));
 SELECT coach_id INTO current_owner FROM public.clients WHERE id=p_client_id FOR UPDATE;
 IF NOT FOUND OR current_owner IS DISTINCT FROM p_expected_coach_id THEN RAISE EXCEPTION 'Client assignment changed; refresh first' USING ERRCODE='PT409'; END IF;
 IF NOT private.pf_active_team_coach(p_new_coach_id) THEN RAISE EXCEPTION 'Destination coach is not active' USING ERRCODE='PT409'; END IF;
 IF EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.client_id=p_client_id)
 OR EXISTS(SELECT 1 FROM private.client_deletion_leases l WHERE l.client_id=p_client_id AND l.expires_at>clock_timestamp()) THEN
  RAISE EXCEPTION 'Client has a deletion operation; resolve it before transfer' USING ERRCODE='PT409';
 END IF;
 UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;
 DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id;
 INSERT INTO public.coach_client_assignments(coach_id,client_id) VALUES(p_new_coach_id,p_client_id);
 INSERT INTO private.coach_team_audit(actor_id,action,subject_id,client_id,previous_owner_id) VALUES(auth.uid(),'transfer_client',p_new_coach_id,p_client_id,current_owner);
 RETURN true;
END;
$function$
;
