-- PROPOSAL ONLY — NOT APPLIED — OWNER APPROVAL REQUIRED FOR PRODUCTION.
-- Pure Function coach application: trainer program library, weekly assignment,
-- client planning context and attributed notes.
--
-- Baseline: the deployed coach release dcc57c7. On that schema
-- public.program_templates has no version column, direct UPDATE is revoked and
-- edits go through public.pf_update_program_template; public.profiles has no
-- display_name (coach names live in the Auth user metadata).
--
-- Dependencies, each already deployed or applied earlier in this release:
--   private.basic_is_coach(), private.can_manage_client(text), private.my_client_id()
--   public.program_templates, public.coach_notes_secure, public.workouts
--   public.save_coach_workout_batch(jsonb)   (phase1_coach_acceptance.sql)
-- No organization, tenant, entitlement, control-plane or Realtime object is
-- referenced. This file is additive: no existing template, note, client or
-- workout is rewritten, renumbered or deleted, and it is safe to re-apply.
BEGIN;

-- 1. Immutable program number and a revision token for optimistic concurrency.
DO $columns$ BEGIN
  IF NOT EXISTS (SELECT FROM information_schema.columns
      WHERE table_schema='public' AND table_name='program_templates' AND column_name='program_number') THEN
    ALTER TABLE public.program_templates ADD COLUMN program_number bigint GENERATED ALWAYS AS IDENTITY;
  END IF;
  IF NOT EXISTS (SELECT FROM information_schema.columns
      WHERE table_schema='public' AND table_name='program_templates' AND column_name='revision') THEN
    ALTER TABLE public.program_templates ADD COLUMN revision bigint NOT NULL DEFAULT 1;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conname='program_number_unique'
      AND conrelid='public.program_templates'::regclass) THEN
    ALTER TABLE public.program_templates ADD CONSTRAINT program_number_unique UNIQUE (program_number);
  END IF;
END $columns$;

-- The number and owner never change, and every write advances the revision so a
-- stale editor is refused instead of overwriting a newer program. The existing
-- pf_update_program_template path keeps working and also advances the revision.
CREATE OR REPLACE FUNCTION private.pf_program_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF (NEW.id,NEW.owner_id,NEW.program_number) IS DISTINCT FROM (OLD.id,OLD.owner_id,OLD.program_number) THEN
    RAISE EXCEPTION 'Program identity is immutable' USING ERRCODE='42501';
  END IF;
  NEW.revision := OLD.revision + 1;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS program_identity ON public.program_templates;
CREATE TRIGGER program_identity BEFORE UPDATE ON public.program_templates
  FOR EACH ROW EXECUTE FUNCTION private.pf_program_update_guard();

-- A display name is shown only when it is a real name, never an email or a UUID.
CREATE OR REPLACE FUNCTION private.pf_coach_label(p_id uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT nullif(btrim(u.raw_user_meta_data->>'display_name'),'')
  FROM auth.users u
  WHERE u.id=p_id
    AND btrim(coalesce(u.raw_user_meta_data->>'display_name','')) <> ''
    AND btrim(u.raw_user_meta_data->>'display_name') !~ '[@]'
    AND btrim(u.raw_user_meta_data->>'display_name') !~ '^[a-fA-F0-9-]{36}$'
$$;

-- A draft belongs to its author. A ready program is shared with every verified
-- coach of this single-team application; this is the coach-scoped form of the
-- rule and is replaced by the organization scope only if that schema is adopted.
CREATE OR REPLACE FUNCTION private.pf_program_visible(p_owner uuid,p_data jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT coalesce(private.basic_is_coach(),false)
    AND (p_owner=auth.uid() OR coalesce(p_data#>>'{library,status}','ready')='ready')
$$;

CREATE OR REPLACE FUNCTION public.pf_list_trainer_programs() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'data',t.data || jsonb_build_object('id',t.id,'days',CASE WHEN jsonb_typeof(t.data->'days')='array' THEN t.data->'days' ELSE '[]'::jsonb END),
    'number',t.program_number,'revision',t.revision,'ownerId',t.owner_id,
    'designer',private.pf_coach_label(t.owner_id),'editable',t.owner_id=auth.uid()
  ) ORDER BY t.program_number DESC),'[]'::jsonb)
  FROM public.program_templates t
  WHERE private.pf_program_visible(t.owner_id,t.data)
$$;

CREATE OR REPLACE FUNCTION public.pf_save_trainer_program(p_id text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  rev bigint;
  d jsonb := p_data->'library';
BEGIN
  IF NOT coalesce(private.basic_is_coach(),false) THEN
    RAISE EXCEPTION 'Authorized trainer required' USING ERRCODE='42501';
  END IF;
  IF p_id IS NULL OR length(p_id) NOT BETWEEN 1 AND 128 OR p_data->>'id' IS DISTINCT FROM p_id
    OR coalesce(length(btrim(p_data->>'name')),0) NOT BETWEEN 1 AND 160
    OR coalesce(d->>'status','') NOT IN ('draft','ready')
    OR coalesce(length(btrim(d->>'category')),0) NOT BETWEEN 1 AND 80 OR coalesce(length(d->>'goal'),0)>2000
    OR coalesce(d#>>'{duration,unit}','') NOT IN ('weeks','months')
    OR coalesce((d#>>'{duration,value}')::int,0) NOT BETWEEN 1 AND
      (CASE WHEN d#>>'{duration,unit}'='months' THEN 12 ELSE 52 END)
    OR coalesce((d->>'sessionsPerWeek')::int,0) NOT BETWEEN 1 AND 7
    OR jsonb_typeof(p_data->'days') IS DISTINCT FROM 'array'
    OR octet_length(p_data::text)>2000000 THEN
    RAISE EXCEPTION 'Invalid program details' USING ERRCODE='22023';
  END IF;
  IF jsonb_array_length(p_data->'days') > 371 OR (d->>'status'='ready' AND jsonb_array_length(p_data->'days')=0)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x
      WHERE coalesce((x->>'offset')::int,-1) NOT BETWEEN 0 AND
          (CASE WHEN d#>>'{duration,unit}'='weeks' THEN (d#>>'{duration,value}')::int*7-1
                ELSE least(370,(d#>>'{duration,value}')::int*31-1) END)
        OR jsonb_typeof(x#>'{workout,blocks}') IS DISTINCT FROM 'array')
    OR (d->>'status'='ready' AND EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x
      WHERE x#>'{workout,blocks}'='[]'::jsonb))
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x GROUP BY (x->>'offset')::int HAVING count(*)>1)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x GROUP BY (x->>'offset')::int/7
      HAVING count(*)>(d->>'sessionsPerWeek')::int)
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'days') x CROSS JOIN LATERAL jsonb_array_elements(x#>'{workout,blocks}') b
      WHERE coalesce(b->>'id','')='' OR coalesce(b->>'name','')='' OR coalesce((b->>'sets')::int,-1) NOT BETWEEN 0 AND 100) THEN
    RAISE EXCEPTION 'Invalid schedule or prescriptions' USING ERRCODE='22023';
  END IF;
  IF p_version IS NULL THEN
    INSERT INTO public.program_templates(id,owner_id,data) VALUES(p_id,auth.uid(),p_data)
      ON CONFLICT (id) DO NOTHING RETURNING revision INTO rev;
  ELSE
    UPDATE public.program_templates SET data=p_data WHERE id=p_id AND owner_id=auth.uid() AND revision=p_version
      RETURNING revision INTO rev;
  END IF;
  IF rev IS NULL THEN RAISE EXCEPTION 'Program changed or is unavailable. Reload programs.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;

CREATE TABLE IF NOT EXISTS private.client_training_context (
  client_id text PRIMARY KEY REFERENCES public.clients(id) ON DELETE CASCADE,
  data jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1
);
REVOKE ALL ON private.client_training_context FROM PUBLIC, anon, authenticated;
CREATE OR REPLACE FUNCTION public.pf_get_training_context(p_client text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_client IS NULL OR (NOT coalesce(private.can_manage_client(p_client),false) AND private.my_client_id() IS DISTINCT FROM p_client)
  THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  RETURN (SELECT jsonb_build_object('data',data,'version',version) FROM private.client_training_context WHERE client_id=p_client);
END $$;
CREATE OR REPLACE FUNCTION public.pf_save_training_context(p_client text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rev bigint;
BEGIN
  IF NOT coalesce(private.can_manage_client(p_client),false) THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_data->'goals') IS DISTINCT FROM 'array' OR jsonb_typeof(p_data->'limitations') IS DISTINCT FROM 'array'
    OR octet_length(p_data::text)>40000 THEN RAISE EXCEPTION 'Invalid goals or limitations' USING ERRCODE='22023'; END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g
      WHERE coalesce(length(btrim(g->>'label')),0) NOT BETWEEN 1 AND 200 OR jsonb_typeof(g->'patterns') IS DISTINCT FROM 'array')
    OR EXISTS (SELECT FROM jsonb_array_elements(p_data->'limitations') l
      WHERE coalesce(l->>'kind','') NOT IN ('movement','exercise','equipment')
        OR coalesce(length(btrim(l->>'value')),0) NOT BETWEEN 1 AND 200) THEN
    RAISE EXCEPTION 'Invalid goal or limitation entry' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_data->'goals') g CROSS JOIN LATERAL jsonb_array_elements(g->'patterns') p
    WHERE jsonb_typeof(p)<>'string') THEN RAISE EXCEPTION 'Invalid movement tag' USING ERRCODE='22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('trainer-context:' || p_client,0));
  INSERT INTO private.client_training_context AS c(client_id,data)
    SELECT p_client,p_data WHERE p_version=0 OR EXISTS (SELECT FROM private.client_training_context WHERE client_id=p_client)
    ON CONFLICT (client_id) DO UPDATE SET data=excluded.data,version=c.version+1 WHERE c.version=p_version
    RETURNING version INTO rev;
  IF rev IS NULL THEN RAISE EXCEPTION 'Client context changed. Reload to retry.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;

-- Attribution comes from the database identity and timestamp, never the browser.
DO $note_columns$ BEGIN
  IF NOT EXISTS (SELECT FROM information_schema.columns
      WHERE table_schema='public' AND table_name='coach_notes_secure' AND column_name='author_id') THEN
    ALTER TABLE public.coach_notes_secure ADD COLUMN author_id uuid, ADD COLUMN authored_at timestamptz,
      ADD COLUMN author_label text;
  END IF;
END $note_columns$;
CREATE OR REPLACE FUNCTION private.pf_note_attribution() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    NEW.author_id := auth.uid(); NEW.authored_at := statement_timestamp();
    NEW.author_label := private.pf_coach_label(auth.uid());
  ELSE
    NEW.author_id := OLD.author_id; NEW.authored_at := OLD.authored_at; NEW.author_label := OLD.author_label;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trainer_note_author ON public.coach_notes_secure;
CREATE TRIGGER trainer_note_author BEFORE INSERT OR UPDATE ON public.coach_notes_secure
  FOR EACH ROW EXECUTE FUNCTION private.pf_note_attribution();

CREATE OR REPLACE FUNCTION public.pf_add_client_training_note(p_client text,p_id text,p_text text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF auth.uid() IS NULL OR private.my_client_id() IS DISTINCT FROM p_client OR p_client IS NULL THEN
    RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501';
  END IF;
  IF coalesce(length(btrim(p_text)),0) NOT BETWEEN 1 AND 4000 OR coalesce(length(p_id),0) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'Invalid note' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.coach_notes_secure(id,client_id,date,text,shared)
    VALUES(p_id,p_client,(statement_timestamp() AT TIME ZONE 'UTC')::date,btrim(p_text),true)
  ON CONFLICT (id) DO NOTHING;
  IF NOT EXISTS (SELECT FROM public.coach_notes_secure WHERE id=p_id AND client_id=p_client
    AND author_id=auth.uid() AND text=btrim(p_text)) THEN
    RAISE EXCEPTION 'Note identifier already used' USING ERRCODE='40001';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS private.trainer_program_assignments (
  actor uuid NOT NULL,
  request_id uuid NOT NULL,
  request jsonb NOT NULL,
  receipt jsonb NOT NULL,
  written_in xid8 NOT NULL DEFAULT pg_current_xact_id(),
  PRIMARY KEY (actor,request_id)
);
REVOKE ALL ON private.trainer_program_assignments FROM PUBLIC, anon, authenticated;

-- Only the server may write program provenance, and it survives later client edits.
CREATE OR REPLACE FUNCTION private.pf_workout_program_source() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE source jsonb;
BEGIN
  IF TG_OP='UPDATE' THEN
    source := OLD.data->'programSource';
  ELSIF NEW.data ? 'programSource' THEN
    SELECT a.receipt-'assigned'-'skipped' INTO source
      FROM private.trainer_program_assignments a
      WHERE a.written_in=pg_current_xact_id() AND a.actor=auth.uid() AND a.request_id::text=NEW.data#>>'{programSource,assignmentId}'
        AND a.request->>2=NEW.client_id AND NEW.id ~ ('^pa-' || a.request_id::text || '-[0-9]+$');
  END IF;
  NEW.data := NEW.data-'programSource';
  IF source IS NOT NULL THEN NEW.data := NEW.data || jsonb_build_object('programSource',source); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS workout_program_source ON public.workouts;
CREATE TRIGGER workout_program_source BEFORE INSERT OR UPDATE ON public.workouts
  FOR EACH ROW EXECUTE FUNCTION private.pf_workout_program_source();

CREATE OR REPLACE FUNCTION public.pf_assign_trainer_program(p_request_id uuid,p_program text,p_revision bigint,p_client text,
    p_start date,p_weekdays int[],p_amount int,p_unit text,p_preview date[],p_skip date[],p_context_version bigint DEFAULT 0) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_actor uuid := auth.uid();
  source public.program_templates;
  receipt jsonb;
  prior jsonb;
  request jsonb := jsonb_build_array(p_program,p_revision,p_client,p_start,p_weekdays,p_amount,p_unit,p_preview,p_skip,p_context_version);
  deadline date;
  offsets int[];
  dates date[] := '{}';
  changes jsonb := '[]';
  item record;
  w jsonb;
  fresh_blocks jsonb;
  fresh_sessions jsonb;
  new_id text;
  actual_skip date[];
  attribution jsonb;
BEGIN
  IF v_actor IS NULL OR p_request_id IS NULL OR NOT coalesce(private.can_manage_client(p_client),false)
  THEN RAISE EXCEPTION 'Client unavailable' USING ERRCODE='42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_actor::text || ':' || p_request_id::text,0));
  SELECT a.request,a.receipt INTO prior,receipt FROM private.trainer_program_assignments a
    WHERE a.actor=v_actor AND a.request_id=p_request_id;
  IF FOUND THEN
    IF prior IS DISTINCT FROM request THEN RAISE EXCEPTION 'Request identifier already used' USING ERRCODE='22023'; END IF;
    RETURN receipt;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('trainer-context:' || p_client,0));
  IF p_context_version IS DISTINCT FROM coalesce((SELECT version FROM private.client_training_context WHERE client_id=p_client),0)
  THEN RAISE EXCEPTION 'Client goals or limitations changed. Review them again.' USING ERRCODE='40001'; END IF;
  SELECT * INTO source FROM public.program_templates WHERE id=p_program FOR SHARE;
  IF NOT FOUND OR NOT private.pf_program_visible(source.owner_id,source.data)
    OR coalesce(source.data#>>'{library,status}','ready')<>'ready'
  THEN RAISE EXCEPTION 'Ready program unavailable' USING ERRCODE='42501'; END IF;
  IF source.revision IS DISTINCT FROM p_revision THEN RAISE EXCEPTION 'Program changed. Preview it again.' USING ERRCODE='40001'; END IF;
  IF p_start IS NULL OR NOT isfinite(p_start) OR p_start NOT BETWEEN DATE '1900-01-01' AND DATE '9998-01-01'
    OR coalesce(p_unit,'') NOT IN ('weeks','months') OR coalesce(p_amount,0) NOT BETWEEN 1 AND
      (CASE WHEN p_unit='months' THEN 12 ELSE 52 END)
    OR coalesce(cardinality(p_weekdays),0) NOT BETWEEN 1 AND 7
    OR EXISTS (SELECT FROM unnest(p_weekdays) d WHERE d IS NULL OR d NOT BETWEEN 0 AND 6)
    OR cardinality(p_weekdays)<>(SELECT count(DISTINCT d) FROM unnest(p_weekdays) d)
  THEN RAISE EXCEPTION 'Invalid dates or training days' USING ERRCODE='22023'; END IF;
  deadline := CASE WHEN p_unit='months' THEN (p_start+make_interval(months=>p_amount))::date ELSE p_start+7*p_amount END;
  offsets := ARRAY(SELECT (d-extract(isodow FROM p_start)::int+8)%7 FROM unnest(p_weekdays) d ORDER BY 1);
  attribution := jsonb_build_object('programId',p_program,'programNumber',source.program_number,
    'revision',p_revision,'createdBy',source.owner_id,'assignedBy',v_actor,'assignmentId',p_request_id,
    'createdByName',private.pf_coach_label(source.owner_id),'assignedByName',private.pf_coach_label(v_actor));
  FOR item IN
    SELECT s.workout,s.wk,row_number() OVER(PARTITION BY s.wk ORDER BY s.day_offset,s.ord) AS position,s.ord
      FROM (SELECT x->'workout' workout,(x->>'offset')::int AS day_offset,(x->>'offset')::int/7 wk,ord
        FROM jsonb_array_elements(source.data->'days') WITH ORDINALITY j(x,ord)) s ORDER BY s.day_offset,s.ord
  LOOP
    IF item.wk NOT BETWEEN 0 AND 52 OR item.position>cardinality(offsets)
      OR jsonb_typeof(item.workout->'blocks') IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'Source week requires more days or an updated schedule' USING ERRCODE='22023'; END IF;
    dates := array_append(dates,p_start+item.wk*7+offsets[item.position]);
    IF dates[cardinality(dates)]>=deadline THEN RAISE EXCEPTION 'Duration cuts off workouts' USING ERRCODE='22023'; END IF;
    IF dates[cardinality(dates)] = ANY(coalesce(p_skip,'{}')) THEN CONTINUE; END IF;
    new_id := 'pa-' || p_request_id || '-' || item.ord;
    SELECT coalesce(jsonb_agg((b-'loggedSets'-'rpe'-'pain'-'clientNote') ||
      jsonb_build_object('id',new_id||'-'||ord,'loggedSets',(
        SELECT coalesce(jsonb_agg(jsonb_build_object('setNumber',n,'kg',nullif(b->'loadKg','0'::jsonb),
          'reps',NULL,'completed',false) ORDER BY n),'[]')
        FROM generate_series(1,least(100,greatest(0,(b->>'sets')::int))) n
      )) ORDER BY ord),'[]') INTO fresh_blocks
      FROM jsonb_array_elements(item.workout->'blocks') WITH ORDINALITY x(b,ord);
    SELECT coalesce(jsonb_agg((s-'blockIds'-'id'-'key') || jsonb_build_object(
      'id',new_id||'-session-'||idx,'key',new_id||'-session-'||idx,'blockIds',(
        SELECT coalesce(jsonb_agg(new_id||'-'||ord ORDER BY ord),'[]')
        FROM jsonb_array_elements(item.workout->'blocks') WITH ORDINALITY x(b,ord)
        WHERE (s->'blockIds') ? (b->>'id')
      )) ORDER BY idx),'[]') INTO fresh_sessions
      FROM jsonb_array_elements(coalesce(item.workout->'copiedSessions','[]')) WITH ORDINALITY q(s,idx);
    w := (item.workout-'completedAt'-'sessionRpe'-'clientFeedback'-'copiedSessions') ||
      jsonb_build_object('id',new_id,'date',dates[cardinality(dates)],'status','planned','blocks',fresh_blocks,
        'copiedSessions',fresh_sessions,'programSource',attribution);
    changes := changes || jsonb_build_array(jsonb_build_object('id',new_id,'client_id',p_client,
      'date',dates[cardinality(dates)],'data',w));
  END LOOP;
  IF cardinality(dates)=0 OR dates IS DISTINCT FROM p_preview THEN
    RAISE EXCEPTION 'Schedule changed. Preview it again.' USING ERRCODE='40001';
  END IF;
  actual_skip := ARRAY(SELECT date FROM public.workouts WHERE client_id=p_client AND date=ANY(dates) ORDER BY date);
  IF actual_skip IS DISTINCT FROM coalesce(p_skip,'{}') THEN
    RAISE EXCEPTION 'Resolve occupied dates in the preview' USING ERRCODE='40001';
  END IF;
  IF jsonb_array_length(changes)=0 THEN RAISE EXCEPTION 'All scheduled dates are occupied' USING ERRCODE='22023'; END IF;
  receipt := attribution || jsonb_build_object('assigned',jsonb_array_length(changes),'skipped',cardinality(actual_skip));
  INSERT INTO private.trainer_program_assignments(actor,request_id,request,receipt)
    VALUES(v_actor,p_request_id,request,receipt);
  PERFORM * FROM public.save_coach_workout_batch(changes);
  RETURN receipt;
END $$;

REVOKE ALL ON FUNCTION private.pf_program_update_guard(),private.pf_coach_label(uuid),
  private.pf_program_visible(uuid,jsonb),private.pf_note_attribution(),
  private.pf_workout_program_source() FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.pf_list_trainer_programs(),public.pf_save_trainer_program(text,bigint,jsonb),
  public.pf_add_client_training_note(text,text,text),
  public.pf_get_training_context(text), public.pf_save_training_context(text,bigint,jsonb),
  public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.pf_list_trainer_programs(),public.pf_save_trainer_program(text,bigint,jsonb),
  public.pf_add_client_training_note(text,text,text),
  public.pf_get_training_context(text), public.pf_save_training_context(text,bigint,jsonb),
  public.pf_assign_trainer_program(uuid,text,bigint,text,date,int[],int,text,date[],date[],bigint) TO authenticated;
COMMIT;
