-- Pure Function: Coaching Intelligence Phase 1, reconciled with verified Production
-- catalog evidence (read-only). Additive; extends existing mechanisms, never duplicates.
--
-- Verified Production posture (from an authorized read-only catalog query):
--  * clients read: coach AND coach_id = auth.uid(), OR id = private.my_client_id();
--  * clients coach insert: private.basic_is_coach() AND coach_id = auth.uid();
--  * clients scoped update: private.can_manage_client(id) OR id = private.my_client_id();
--  * clients scoped delete: private.can_manage_client(id);
--  * workouts scoped read: coach owning the client, OR client_id = private.my_client_id();
--  * workouts coach insert/update/delete: private.can_manage_client(client_id);
--  * private.can_manage_client: verified coach status and client ownership;
--  * private.has_profile: profiles with role coach or client.
--  * public.coach_client_assignments (coach_id uuid, client_id text) already exists.
--  * private.coach_team_audit, public.pf_transfer_team_client,
--    private.assign_new_client, public.pf_update_program_template and
--    public.save_workout_results_secure already exist with their guards.
--  * Storage: client-videos, inbody-printouts and message-media use
--    private.can_manage_client and private.my_client_id.
--  * Realtime: clients, workouts, exercises, messages, coach_messages, referrals.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Fail closed unless the verified baseline shape is present.
DO $guard$
BEGIN
  IF to_regclass('public.clients') IS NULL
     OR to_regclass('public.workouts') IS NULL
     OR to_regclass('public.program_templates') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR to_regclass('public.coach_notes_secure') IS NULL
     OR to_regclass('public.coach_client_assignments') IS NULL
     OR to_regclass('public.coach_messages') IS NULL
     OR to_regclass('private.settings') IS NULL
     OR to_regprocedure('private.can_manage_client(text)') IS NULL
     OR to_regprocedure('private.my_client_id()') IS NULL
     OR to_regprocedure('public.save_workout_results_secure(text,text,timestamptz,jsonb)') IS NULL
  THEN RAISE EXCEPTION 'Phase 1 baseline drifted from the verified catalog; stop' USING ERRCODE='55000';
  END IF;
END $guard$;

/* ===========================================================================
 * 1. Organization, location and membership (new; the future multi-location layer)
 * ======================================================================== */

CREATE TABLE IF NOT EXISTS public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  timezone text NOT NULL DEFAULT 'UTC' CHECK (length(timezone) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
CREATE INDEX IF NOT EXISTS locations_org_idx ON public.locations (organization_id);

CREATE TABLE IF NOT EXISTS public.org_members (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  org_role text NOT NULL CHECK (org_role IN ('owner','trainer')),
  created_at timestamptz NOT NULL DEFAULT now(),
  deactivated_at timestamptz
);
CREATE INDEX IF NOT EXISTS org_members_org_role_idx ON public.org_members (organization_id, org_role);

ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS organization_id uuid;
ALTER TABLE public.clients ADD COLUMN IF NOT EXISTS location_id uuid REFERENCES public.locations(id) ON DELETE SET NULL;

INSERT INTO public.organizations (name)
SELECT coalesce(nullif((SELECT value FROM private.settings WHERE key = 'org_name'), ''), 'Pure Function')
WHERE NOT EXISTS (SELECT 1 FROM public.organizations);

UPDATE public.clients
SET organization_id = (SELECT id FROM public.organizations ORDER BY created_at, id LIMIT 1)
WHERE organization_id IS NULL;

ALTER TABLE public.clients ALTER COLUMN organization_id SET NOT NULL;
ALTER TABLE public.clients DROP CONSTRAINT IF EXISTS clients_organization_fk;
ALTER TABLE public.clients
  ADD CONSTRAINT clients_organization_fk FOREIGN KEY (organization_id)
  REFERENCES public.organizations(id) ON DELETE RESTRICT;

INSERT INTO public.org_members (user_id, organization_id, org_role)
SELECT p.id, o.id, CASE WHEN private.pf_head_coach_email(p.id) THEN 'owner' ELSE 'trainer' END
FROM public.profiles p
CROSS JOIN LATERAL (SELECT id FROM public.organizations ORDER BY created_at, id LIMIT 1) o
WHERE p.role = 'coach'
ON CONFLICT (user_id) DO NOTHING;

/* ===========================================================================
 * 2. Authorized trainer-client assignment: extend the existing table
 * ======================================================================== */

ALTER TABLE public.coach_client_assignments
  ADD COLUMN IF NOT EXISTS assignment_role text NOT NULL DEFAULT 'primary'
    CHECK (assignment_role IN ('primary','contributing','delivering'));
ALTER TABLE public.coach_client_assignments
  ADD COLUMN IF NOT EXISTS granted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.coach_client_assignments
  ADD COLUMN IF NOT EXISTS granted_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.coach_client_assignments
  ADD COLUMN IF NOT EXISTS revoked_at timestamptz;

-- Every existing row is the creating coach's primary assignment; nothing moves.
UPDATE public.coach_client_assignments SET assignment_role = 'primary' WHERE assignment_role IS NULL;

CREATE INDEX IF NOT EXISTS coach_client_assignments_client_idx
  ON public.coach_client_assignments (client_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS coach_client_assignments_coach_idx
  ON public.coach_client_assignments (coach_id) WHERE revoked_at IS NULL;

/* ===========================================================================
 * 3. Helpers: extend the verified helpers, never duplicate their rules
 * ======================================================================== */

CREATE OR REPLACE FUNCTION private.pf_is_active_member() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT EXISTS (SELECT 1 FROM public.org_members m
                 WHERE m.user_id = auth.uid() AND m.deactivated_at IS NULL);
$f$;

CREATE OR REPLACE FUNCTION private.pf_org_of_client(p_client_id text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT organization_id FROM public.clients WHERE id = p_client_id;
$f$;

CREATE OR REPLACE FUNCTION private.pf_org_of_user(p_user_id uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT organization_id FROM public.org_members
  WHERE user_id = p_user_id AND deactivated_at IS NULL;
$f$;

CREATE OR REPLACE FUNCTION private.pf_is_org_owner(p_org uuid DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT EXISTS (SELECT 1 FROM public.org_members m
                 WHERE m.user_id = auth.uid() AND m.org_role = 'owner' AND m.deactivated_at IS NULL
                   AND (p_org IS NULL OR m.organization_id = p_org));
$f$;

CREATE OR REPLACE FUNCTION private.pf_head_coach_email(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT EXISTS (SELECT 1 FROM public.profiles p JOIN auth.users u ON u.id = p.id
                 JOIN private.settings s ON lower(s.value) = lower(u.email)
                 WHERE p.id = p_user_id AND s.key = 'coach_email');
$f$;

/** Read: the verified coach-owner path, the client path, an active grant, or the owner. */
CREATE OR REPLACE FUNCTION private.pf_can_read_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.can_manage_client(p_client_id)
      OR p_client_id = private.my_client_id()
      OR EXISTS (SELECT 1 FROM public.coach_client_assignments a
                 WHERE a.client_id = p_client_id AND a.coach_id = auth.uid()
                   AND a.revoked_at IS NULL AND private.pf_is_active_member())
      OR private.pf_is_org_owner(private.pf_org_of_client(p_client_id));
$f$;

/** Manage: the verified helper plus a primary/contributing grant, or the owner. */
CREATE OR REPLACE FUNCTION private.pf_can_manage_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.can_manage_client(p_client_id)
      OR EXISTS (SELECT 1 FROM public.coach_client_assignments a
                 WHERE a.client_id = p_client_id AND a.coach_id = auth.uid()
                   AND a.revoked_at IS NULL AND a.assignment_role IN ('primary','contributing')
                   AND private.pf_is_active_member())
      OR private.pf_is_org_owner(private.pf_org_of_client(p_client_id));
$f$;

/** Deliver: manage access, or a delivering grant for that one client's sessions. */
CREATE OR REPLACE FUNCTION private.pf_can_deliver_for_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.pf_can_manage_client(p_client_id)
      OR EXISTS (SELECT 1 FROM public.coach_client_assignments a
                 WHERE a.client_id = p_client_id AND a.coach_id = auth.uid()
                   AND a.revoked_at IS NULL AND a.assignment_role = 'delivering'
                   AND private.pf_is_active_member());
$f$;

REVOKE ALL ON FUNCTION private.pf_is_active_member(), private.pf_org_of_client(text),
  private.pf_org_of_user(uuid), private.pf_is_org_owner(uuid), private.pf_head_coach_email(uuid),
  private.pf_can_read_client(text), private.pf_can_manage_client(text),
  private.pf_can_deliver_for_client(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.pf_is_org_owner(uuid), private.pf_is_active_member(),
  private.pf_org_of_user(uuid), private.pf_org_of_client(text), private.pf_head_coach_email(uuid),
  private.pf_can_read_client(text), private.pf_can_manage_client(text),
  private.pf_can_deliver_for_client(text) TO authenticated;

/* ===========================================================================
 * 4. Replace the six verified policies with the scoped helpers
 * ======================================================================== */

DROP POLICY IF EXISTS "clients read" ON public.clients;
CREATE POLICY "clients read" ON public.clients FOR SELECT TO authenticated
  USING ((SELECT private.pf_can_read_client(id)));

DROP POLICY IF EXISTS "clients insert" ON public.clients;
CREATE POLICY "clients insert" ON public.clients FOR INSERT TO authenticated
  WITH CHECK (
    (SELECT private.pf_is_org_owner(organization_id))
    OR ((SELECT private.basic_is_coach()) AND coach_id = (SELECT auth.uid()))
  );

DROP POLICY IF EXISTS "clients update" ON public.clients;
CREATE POLICY "clients update" ON public.clients FOR UPDATE TO authenticated
  USING ((SELECT private.pf_can_manage_client(id)) OR id = (SELECT private.my_client_id()))
  WITH CHECK ((SELECT private.pf_can_manage_client(id)) OR id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "clients delete" ON public.clients;
CREATE POLICY "clients delete" ON public.clients FOR DELETE TO authenticated
  USING ((SELECT private.pf_can_manage_client(id)));

DROP POLICY IF EXISTS "workouts read" ON public.workouts;
CREATE POLICY "workouts read" ON public.workouts FOR SELECT TO authenticated
  USING ((SELECT private.pf_can_read_client(client_id)));

DROP POLICY IF EXISTS "workouts insert" ON public.workouts;
CREATE POLICY "workouts insert" ON public.workouts FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.pf_can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "workouts update" ON public.workouts;
CREATE POLICY "workouts update" ON public.workouts FOR UPDATE TO authenticated
  USING ((SELECT private.pf_can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()))
  WITH CHECK ((SELECT private.pf_can_manage_client(client_id)) OR client_id = (SELECT private.my_client_id()));

DROP POLICY IF EXISTS "workouts delete" ON public.workouts;
CREATE POLICY "workouts delete" ON public.workouts FOR DELETE TO authenticated
  USING ((SELECT private.pf_can_manage_client(client_id)));

/* ===========================================================================
 * 5. New-table RLS, grants and policies
 * ======================================================================== */

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coach_client_assignments ENABLE ROW LEVEL SECURITY;

DO $drop$
DECLARE p record;
BEGIN
  FOR p IN SELECT schemaname, tablename, policyname FROM pg_policies
            WHERE policyname IN ('organizations member read','organizations owner write',
                                 'locations member read','locations owner write','locations owner update',
                                 'org members self read','org members owner insert','org members owner update',
                                 'assignments own read','assignments owner insert','assignments owner update')
  LOOP EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', p.policyname, p.schemaname, p.tablename); END LOOP;
END $drop$;

GRANT SELECT ON public.organizations, public.locations, public.org_members,
  public.coach_client_assignments TO authenticated;
GRANT UPDATE ON public.organizations TO authenticated;
GRANT INSERT, UPDATE ON public.locations, public.org_members, public.coach_client_assignments TO authenticated;

CREATE POLICY "organizations member read" ON public.organizations FOR SELECT TO authenticated
  USING (id = (SELECT private.pf_org_of_user((SELECT auth.uid()))));
CREATE POLICY "organizations owner write" ON public.organizations FOR UPDATE TO authenticated
  USING ((SELECT private.pf_is_org_owner(id))) WITH CHECK ((SELECT private.pf_is_org_owner(id)));
CREATE POLICY "locations member read" ON public.locations FOR SELECT TO authenticated
  USING (organization_id = (SELECT private.pf_org_of_user((SELECT auth.uid()))));
CREATE POLICY "locations owner write" ON public.locations FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.pf_is_org_owner(organization_id)));
CREATE POLICY "locations owner update" ON public.locations FOR UPDATE TO authenticated
  USING ((SELECT private.pf_is_org_owner(organization_id)))
  WITH CHECK ((SELECT private.pf_is_org_owner(organization_id)));
CREATE POLICY "org members self read" ON public.org_members FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT private.pf_is_org_owner(organization_id)));
CREATE POLICY "org members owner insert" ON public.org_members FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.pf_is_org_owner(organization_id)));
CREATE POLICY "org members owner update" ON public.org_members FOR UPDATE TO authenticated
  USING ((SELECT private.pf_is_org_owner(organization_id)))
  WITH CHECK ((SELECT private.pf_is_org_owner(organization_id)));
CREATE POLICY "assignments own read" ON public.coach_client_assignments FOR SELECT TO authenticated
  USING (coach_id = (SELECT auth.uid())
         OR coach_id = (SELECT coach_id FROM public.clients WHERE id = client_id)
         OR (SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id))));
CREATE POLICY "assignments owner insert" ON public.coach_client_assignments FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id))));
CREATE POLICY "assignments owner update" ON public.coach_client_assignments FOR UPDATE TO authenticated
  USING ((SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id))))
  WITH CHECK ((SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id))));

/* ===========================================================================
 * 6. Server-enforced attribution, audit and program versions
 * ======================================================================== */

ALTER TABLE public.workouts ADD COLUMN IF NOT EXISTS author_id uuid;
ALTER TABLE public.workouts ADD COLUMN IF NOT EXISTS updated_by uuid;
ALTER TABLE public.workouts ADD COLUMN IF NOT EXISTS delivered_by uuid;
ALTER TABLE public.program_templates ADD COLUMN IF NOT EXISTS updated_by uuid;
ALTER TABLE public.program_templates ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS private.program_versions (
  program_id text NOT NULL,
  version bigint NOT NULL,
  data jsonb NOT NULL,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (program_id, version)
);
REVOKE ALL ON private.program_versions FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS private.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid,
  location_id uuid,
  client_id text,
  actor_id uuid,
  action text NOT NULL,
  subject text NOT NULL,
  subject_id text NOT NULL,
  changed_fields text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON private.audit_events FROM PUBLIC, anon, authenticated;
CREATE INDEX IF NOT EXISTS audit_events_client_idx ON private.audit_events (client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_actor_idx ON private.audit_events (actor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS private.org_guidelines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);
REVOKE ALL ON private.org_guidelines FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.pf_attribution() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE actor uuid := auth.uid();
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A browser-supplied actor is always overwritten; no session is delivered by
    -- creating it, so the delivering trainer is set only on completion.
    NEW.author_id := actor;
    NEW.updated_by := actor;
    NEW.delivered_by := NULL;
  ELSE
    -- The original author is immutable; only the update actor moves.
    NEW.author_id := OLD.author_id;
    NEW.updated_by := actor;
    -- The session status lives inside the JSONB document, not in a column.
    IF (NEW.data ->> 'status') = 'completed' AND (OLD.data ->> 'status') IS DISTINCT FROM 'completed' THEN
      NEW.delivered_by := actor;
    ELSE
      NEW.delivered_by := OLD.delivered_by;
    END IF;
  END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_attribution() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS workouts_attribution ON public.workouts;
CREATE TRIGGER workouts_attribution BEFORE INSERT OR UPDATE ON public.workouts
  FOR EACH ROW EXECUTE FUNCTION private.pf_attribution();

CREATE OR REPLACE FUNCTION private.pf_template_attribution() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
BEGIN
  NEW.updated_by := auth.uid();
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_template_attribution() FROM PUBLIC, anon;
DROP TRIGGER IF EXISTS program_templates_attribution ON public.program_templates;
CREATE TRIGGER program_templates_attribution BEFORE INSERT OR UPDATE ON public.program_templates
  FOR EACH ROW EXECUTE FUNCTION private.pf_template_attribution();

CREATE OR REPLACE FUNCTION private.pf_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE
  changed text[] := '{}';
  key text;
  cid text;
  loc uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    changed := ARRAY['created'];
  ELSIF TG_OP = 'UPDATE' THEN
    FOR key IN SELECT jsonb_object_keys(to_jsonb(NEW)) LOOP
      IF key IN ('updated_at','version','author_id','updated_by','delivered_by') THEN CONTINUE; END IF;
      IF to_jsonb(NEW) -> key IS DISTINCT FROM to_jsonb(OLD) -> key THEN changed := changed || key; END IF;
    END LOOP;
    IF changed = '{}' THEN RETURN NEW; END IF;
  ELSE
    changed := ARRAY['deleted'];
  END IF;

  IF TG_TABLE_NAME = 'clients' THEN
    cid := (CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END);
    loc := (CASE WHEN TG_OP = 'DELETE' THEN OLD.location_id ELSE NEW.location_id END);
  ELSIF TG_TABLE_NAME = 'workouts' THEN
    cid := (CASE WHEN TG_OP = 'DELETE' THEN OLD.client_id ELSE NEW.client_id END);
  ELSIF TG_TABLE_NAME = 'coach_notes_secure' THEN
    cid := (CASE WHEN TG_OP = 'DELETE' THEN OLD.client_id ELSE NEW.client_id END);
  END IF;

  INSERT INTO private.audit_events (organization_id, location_id, client_id, actor_id,
                                    action, subject, subject_id, changed_fields)
  VALUES (private.pf_org_of_client(cid), loc, cid, auth.uid(), lower(TG_OP), TG_TABLE_NAME,
          (CASE WHEN TG_OP = 'DELETE' THEN OLD.id::text ELSE NEW.id::text END), changed);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_audit() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS clients_audit ON public.clients;
CREATE TRIGGER clients_audit AFTER INSERT OR UPDATE OR DELETE ON public.clients
  FOR EACH ROW EXECUTE FUNCTION private.pf_audit();
DROP TRIGGER IF EXISTS workouts_audit ON public.workouts;
CREATE TRIGGER workouts_audit AFTER INSERT OR UPDATE OR DELETE ON public.workouts
  FOR EACH ROW EXECUTE FUNCTION private.pf_audit();
DROP TRIGGER IF EXISTS coach_notes_audit ON public.coach_notes_secure;
CREATE TRIGGER coach_notes_audit AFTER INSERT OR UPDATE OR DELETE ON public.coach_notes_secure
  FOR EACH ROW EXECUTE FUNCTION private.pf_audit();

CREATE OR REPLACE FUNCTION private.pf_template_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.version := 1;
    INSERT INTO private.program_versions (program_id, version, data, actor_id)
    VALUES (NEW.id, 0, NEW.data, auth.uid());
    RETURN NEW;
  END IF;
  INSERT INTO private.program_versions (program_id, version, data, actor_id)
  VALUES (OLD.id, OLD.version, OLD.data, auth.uid());
  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_template_version() FROM PUBLIC, anon;
DROP TRIGGER IF EXISTS program_templates_version ON public.program_templates;
CREATE TRIGGER program_templates_version BEFORE INSERT OR UPDATE ON public.program_templates
  FOR EACH ROW EXECUTE FUNCTION private.pf_template_version();

/* The verified template RPC keeps its ownership and concurrency guards; Phase 1
 * adds only a version-guarded variant beside it. */
CREATE OR REPLACE FUNCTION public.pf_update_template_version(p_id text, p_expected_version bigint, p_data jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE new_version bigint;
BEGIN
  IF NOT private.is_coach() THEN RAISE EXCEPTION 'Coach only' USING ERRCODE='42501'; END IF;
  UPDATE public.program_templates SET data = p_data
   WHERE id = p_id AND version = p_expected_version
  RETURNING version INTO new_version;
  IF new_version IS NULL THEN
    RAISE EXCEPTION 'Program changed on another device; reload first' USING ERRCODE='PT409';
  END IF;
  RETURN new_version;
END;
$f$;
REVOKE ALL ON FUNCTION public.pf_update_template_version(text,bigint,jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_update_template_version(text,bigint,jsonb) TO authenticated;

/* ===========================================================================
 * 7. Owner-only aggregate report and owner-authored guidelines
 * ======================================================================== */

CREATE OR REPLACE FUNCTION public.pf_owner_activity_report(p_from date, p_to date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE org uuid;
BEGIN
  SELECT m.organization_id INTO org FROM public.org_members m
   WHERE m.user_id = auth.uid() AND m.org_role = 'owner' AND m.deactivated_at IS NULL;
  IF org IS NULL THEN RAISE EXCEPTION 'Owner only' USING ERRCODE='42501'; END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 400 THEN
    RAISE EXCEPTION 'Choose a range of up to 400 days' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object(
    'from', p_from, 'to', p_to,
    'clients', (SELECT count(*) FROM public.clients c WHERE c.organization_id = org),
    'locations', (SELECT count(*) FROM public.locations l
                  WHERE l.organization_id = org AND l.archived_at IS NULL),
    'sessions_planned', (SELECT count(*) FROM public.workouts w JOIN public.clients c ON c.id = w.client_id
                         WHERE c.organization_id = org AND w.date BETWEEN p_from AND p_to),
    'sessions_completed', (SELECT count(*) FROM public.workouts w JOIN public.clients c ON c.id = w.client_id
                           WHERE c.organization_id = org AND w.date BETWEEN p_from AND p_to
                             AND w.data ->> 'status' = 'completed'),
    'by_trainer', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
                    SELECT jsonb_build_object('trainer_id', w.updated_by, 'completed', count(*)) AS x
                      FROM public.workouts w JOIN public.clients c ON c.id = w.client_id
                     WHERE c.organization_id = org AND w.date BETWEEN p_from AND p_to
                       AND w.data ->> 'status' = 'completed' AND w.updated_by IS NOT NULL
                     GROUP BY w.updated_by) s),
    'by_location', (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (
                    SELECT jsonb_build_object('location_id', c.location_id, 'clients', count(*)) AS x
                      FROM public.clients c WHERE c.organization_id = org
                     GROUP BY c.location_id) s)
  );
END;
$f$;
REVOKE ALL ON FUNCTION public.pf_owner_activity_report(date,date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_owner_activity_report(date,date) TO authenticated;

CREATE OR REPLACE FUNCTION public.pf_org_guidelines() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE org uuid;
BEGIN
  SELECT m.organization_id INTO org FROM public.org_members m
   WHERE m.user_id = auth.uid() AND m.deactivated_at IS NULL;
  IF org IS NULL THEN RAISE EXCEPTION 'Members only' USING ERRCODE='42501'; END IF;
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'title', g.title, 'body', g.body,
                                                       'created_at', g.created_at)
                                   ORDER BY g.created_at DESC), '[]'::jsonb)
            FROM private.org_guidelines g WHERE g.organization_id = org AND g.archived_at IS NULL);
END;
$f$;
REVOKE ALL ON FUNCTION public.pf_org_guidelines() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_org_guidelines() TO authenticated;

CREATE OR REPLACE FUNCTION public.pf_save_org_guideline(p_id uuid, p_title text, p_body text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE org uuid; saved uuid;
BEGIN
  SELECT m.organization_id INTO org FROM public.org_members m
   WHERE m.user_id = auth.uid() AND m.org_role = 'owner' AND m.deactivated_at IS NULL;
  IF org IS NULL THEN RAISE EXCEPTION 'Owner only' USING ERRCODE='42501'; END IF;
  IF p_title IS NULL OR length(btrim(p_title)) NOT BETWEEN 1 AND 120
     OR p_body IS NULL OR length(p_body) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'Enter a title and a body of up to 4000 characters' USING ERRCODE='22023';
  END IF;
  INSERT INTO private.org_guidelines (organization_id, title, body, created_by)
  VALUES (org, btrim(p_title), p_body, auth.uid()) RETURNING id INTO saved;
  RETURN saved;
END;
$f$;
REVOKE ALL ON FUNCTION public.pf_save_org_guideline(uuid,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_save_org_guideline(uuid,text,text) TO authenticated;

CREATE INDEX IF NOT EXISTS clients_org_location_idx ON public.clients (organization_id, location_id);
CREATE INDEX IF NOT EXISTS workouts_updated_by_idx ON public.workouts (updated_by);
