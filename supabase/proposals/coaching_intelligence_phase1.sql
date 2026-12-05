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
BEGIN;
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
     OR to_regprocedure('public.pf_update_program_template(text,jsonb,jsonb)') IS NULL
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

CREATE OR REPLACE FUNCTION private.pf_head_coach_email(p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT EXISTS (SELECT 1 FROM public.profiles p JOIN auth.users u ON u.id = p.id
                 JOIN private.settings s ON lower(s.value) = lower(u.email)
                 WHERE p.id = p_user_id AND s.key = 'coach_email');
$f$;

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

-- Production enforces a single assignment through a standalone unique index.
-- Preserve one primary per client while allowing separately authorized sharing.
DO $assignment_index$
BEGIN
  IF pg_get_indexdef(to_regclass('public.basic_one_coach_per_client'))
       IS DISTINCT FROM 'CREATE UNIQUE INDEX basic_one_coach_per_client ON public.coach_client_assignments USING btree (client_id)' THEN
    RAISE EXCEPTION 'Phase 1 assignment index differs from approved baseline' USING ERRCODE='55000';
  END IF;
END $assignment_index$;
DROP INDEX public.basic_one_coach_per_client;
CREATE UNIQUE INDEX phase1_one_primary_coach_per_client
  ON public.coach_client_assignments (client_id) WHERE assignment_role = 'primary' AND revoked_at IS NULL;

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
                 WHERE m.user_id = auth.uid() AND m.deactivated_at IS NULL AND private.basic_is_coach());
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
                   AND private.basic_is_coach()
                   AND (p_org IS NULL OR m.organization_id = p_org));
$f$;

-- An existing coach signup still works before explicit membership provisioning
-- in the single-organization deployment. Multiple organizations require an explicit grant.
CREATE FUNCTION private.pf_set_client_organization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
DECLARE org uuid;
BEGIN
  IF TG_OP = 'INSERT' AND auth.uid() IS NOT NULL THEN
    org := private.pf_org_of_user(NEW.coach_id);
    IF org IS NULL AND NEW.coach_id = auth.uid() AND private.basic_is_coach()
        AND NOT EXISTS (SELECT 1 FROM public.org_members WHERE user_id = NEW.coach_id)
        AND (SELECT count(*) FROM public.organizations) = 1 THEN
      INSERT INTO public.org_members(user_id, organization_id, org_role)
      SELECT NEW.coach_id, id, 'trainer' FROM public.organizations
      ON CONFLICT (user_id) DO NOTHING;
      org := private.pf_org_of_user(NEW.coach_id);
    END IF;
    IF org IS NULL OR NOT private.basic_is_coach()
      OR (NEW.organization_id IS NOT NULL AND NEW.organization_id <> org) THEN
      RAISE EXCEPTION 'Client organization is outside the active membership' USING ERRCODE='42501';
    END IF;
    NEW.organization_id := org;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
      RAISE EXCEPTION 'Client organization is immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.location_id IS DISTINCT FROM OLD.location_id AND auth.uid() IS NOT NULL
       AND NOT private.can_manage_client(OLD.id) THEN
      RAISE EXCEPTION 'Client location is coach-managed' USING ERRCODE='42501';
    END IF;
  END IF;
  IF NEW.location_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.locations WHERE id = NEW.location_id AND organization_id = NEW.organization_id
  ) THEN RAISE EXCEPTION 'Location belongs to another organization' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_set_client_organization() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER phase1_client_organization BEFORE INSERT OR UPDATE ON public.clients
FOR EACH ROW EXECUTE FUNCTION private.pf_set_client_organization();

CREATE FUNCTION private.pf_check_assignment() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $f$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.coach_id, NEW.client_id) IS DISTINCT FROM (OLD.coach_id, OLD.client_id) THEN
    RAISE EXCEPTION 'Assignment identity is immutable' USING ERRCODE='42501';
  END IF;
  IF NEW.revoked_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.clients c JOIN public.org_members m ON c.organization_id = m.organization_id
    JOIN public.profiles p ON p.id = m.user_id AND p.role = 'coach'
    WHERE c.id = NEW.client_id AND m.user_id = NEW.coach_id AND m.deactivated_at IS NULL
      AND ((NEW.assignment_role = 'primary') = (c.coach_id = m.user_id))
  ) THEN RAISE EXCEPTION 'Assignment requires an active coach in the client organization' USING ERRCODE='42501'; END IF;
  NEW.granted_by := auth.uid();
  NEW.granted_at := statement_timestamp();
  RETURN NEW;
END;
$f$;
REVOKE ALL ON FUNCTION private.pf_check_assignment() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER phase1_check_assignment BEFORE INSERT OR UPDATE ON public.coach_client_assignments
FOR EACH ROW EXECUTE FUNCTION private.pf_check_assignment();

-- All existing guarded writes and Storage paths use this authority.
CREATE OR REPLACE FUNCTION private.can_manage_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.clients c JOIN public.org_members m ON m.organization_id = c.organization_id
    WHERE c.id = p_client_id AND m.user_id = auth.uid() AND m.deactivated_at IS NULL
      AND (c.coach_id = m.user_id OR m.org_role = 'owner' OR EXISTS (
        SELECT 1 FROM public.coach_client_assignments a
        WHERE a.client_id = c.id AND a.coach_id = m.user_id AND a.revoked_at IS NULL
          AND a.assignment_role = 'contributing')));
$f$;

CREATE OR REPLACE FUNCTION private.pf_can_manage_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.can_manage_client(p_client_id);
$f$;

CREATE OR REPLACE FUNCTION private.pf_can_deliver_for_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT private.can_manage_client(p_client_id) OR (private.basic_is_coach() AND EXISTS (
    SELECT 1 FROM public.clients c JOIN public.coach_client_assignments a ON a.client_id = c.id
    JOIN public.org_members m ON m.user_id = a.coach_id AND m.organization_id = c.organization_id
    WHERE c.id = p_client_id AND m.user_id = auth.uid() AND m.deactivated_at IS NULL
      AND a.revoked_at IS NULL AND a.assignment_role = 'delivering'));
$f$;

CREATE OR REPLACE FUNCTION private.pf_can_read_client(p_client_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $f$
  SELECT coalesce(p_client_id = private.my_client_id(), false) OR private.pf_can_deliver_for_client(p_client_id);
$f$;

REVOKE ALL ON FUNCTION private.pf_is_active_member(), private.pf_org_of_client(text),
  private.pf_org_of_user(uuid), private.pf_is_org_owner(uuid), private.pf_head_coach_email(uuid),
  private.pf_can_read_client(text), private.pf_can_manage_client(text),
  private.pf_can_deliver_for_client(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.pf_is_org_owner(uuid), private.pf_is_active_member(),
  private.pf_org_of_user(uuid), private.pf_org_of_client(text),
  private.pf_can_read_client(text), private.pf_can_manage_client(text),
  private.pf_can_deliver_for_client(text) TO authenticated;

-- Alter the verified read policies in place. Keep the existing RPC-only client result write path.
ALTER POLICY "clients scoped read" ON public.clients USING ((SELECT private.pf_can_read_client(id)));
ALTER POLICY "workouts scoped read" ON public.workouts USING ((SELECT private.pf_can_read_client(client_id)));

-- A shared contributor can edit plans, but cannot delete the client or session.
ALTER POLICY "clients scoped delete" ON public.clients
  USING (private.can_manage_client(id) AND (coach_id = auth.uid() OR private.pf_is_org_owner(organization_id)));
ALTER POLICY "workouts coach delete" ON public.workouts
  USING (private.can_manage_client(client_id) AND EXISTS (
    SELECT 1 FROM public.clients c WHERE c.id = client_id
      AND (c.coach_id = auth.uid() OR private.pf_is_org_owner(c.organization_id))));

-- Keep the existing row lock, expected version, and result-field validation.
DO $guard$
DECLARE def text := pg_get_functiondef('public.save_workout_results_secure(text,text,timestamptz,jsonb)'::regprocedure);
        old_guard text := 'IF auth.uid() IS NULL OR p_client_id IS DISTINCT FROM private.my_client_id() THEN';
BEGIN
  IF length(def) - length(replace(def, old_guard, '')) <> length(old_guard) THEN
    RAISE EXCEPTION 'Phase 1 workout RPC caller guard differs from approved evidence' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(def, old_guard,
    'IF auth.uid() IS NULL OR (p_client_id IS DISTINCT FROM private.my_client_id() AND NOT private.pf_can_deliver_for_client(p_client_id)) THEN');
END $guard$;

/* ===========================================================================
 * 5. New-table RLS, grants and policies
 * ======================================================================== */

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.org_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coach_client_assignments ENABLE ROW LEVEL SECURITY;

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
ALTER POLICY "assignment own read" ON public.coach_client_assignments
  USING (coach_id = (SELECT auth.uid()) OR
         (SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id)) AND private.pf_org_of_client(client_id) IS NOT NULL));
CREATE POLICY "assignments owner insert" ON public.coach_client_assignments FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.pf_is_org_owner(private.pf_org_of_client(client_id))));

DO $transfer$
DECLARE def text := pg_get_functiondef('public.pf_transfer_team_client(text,uuid,uuid)'::regprocedure);
        assignments text := $old$DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id;
 INSERT INTO public.coach_client_assignments(coach_id,client_id) VALUES(p_new_coach_id,p_client_id);$old$;
        ownership text := $old$UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;$old$;
BEGIN
  IF length(def)-length(replace(def, assignments, '')) <> length(assignments)
     OR length(def)-length(replace(def, ownership, '')) <> length(ownership) THEN
    RAISE EXCEPTION 'Phase 1 transfer definition differs from approved baseline' USING ERRCODE='55000';
  END IF;
  EXECUTE replace(replace(def, assignments, $new$DELETE FROM public.coach_client_assignments WHERE client_id=p_client_id AND coach_id=current_owner;
 INSERT INTO public.coach_client_assignments(coach_id,client_id,assignment_role)
 VALUES(p_new_coach_id,p_client_id,'primary')
 ON CONFLICT (coach_id,client_id) DO UPDATE SET assignment_role='primary', revoked_at=NULL;$new$), ownership, $new$IF NOT private.pf_is_org_owner(private.pf_org_of_client(p_client_id)) THEN
  RAISE EXCEPTION 'Transfer requires the client organization owner' USING ERRCODE='42501';
 END IF;
 UPDATE public.clients SET coach_id=p_new_coach_id WHERE id=p_client_id;$new$);
END $transfer$;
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
      NEW.delivered_by := CASE WHEN private.pf_can_deliver_for_client(NEW.client_id) THEN actor END;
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
  org uuid;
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
    org := (CASE WHEN TG_OP = 'DELETE' THEN OLD.organization_id ELSE NEW.organization_id END);
  ELSIF TG_TABLE_NAME = 'workouts' THEN
    cid := (CASE WHEN TG_OP = 'DELETE' THEN OLD.client_id ELSE NEW.client_id END);
  ELSIF TG_TABLE_NAME = 'coach_notes_secure' THEN
    cid := (CASE WHEN TG_OP = 'DELETE' THEN OLD.client_id ELSE NEW.client_id END);
  END IF;

  INSERT INTO private.audit_events (organization_id, location_id, client_id, actor_id,
                                    action, subject, subject_id, changed_fields)
  VALUES (coalesce(org, private.pf_org_of_client(cid)), loc, cid, auth.uid(), lower(TG_OP), TG_TABLE_NAME,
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
DECLARE previous jsonb; actual_version bigint; updated public.program_templates;
BEGIN
  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'Expected version required' USING ERRCODE='22023';
  END IF;
  SELECT data, version INTO previous, actual_version FROM public.program_templates
    WHERE id = p_id AND owner_id = auth.uid() AND private.is_coach() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Program not found or access denied' USING ERRCODE='42501'; END IF;
  IF actual_version <> p_expected_version THEN
    RAISE EXCEPTION 'Program changed on another device; reload first' USING ERRCODE='PT409';
  END IF;
  updated := public.pf_update_program_template(p_id, p_data, previous);
  RETURN updated.version;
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
   WHERE m.user_id = auth.uid() AND m.org_role = 'owner' AND m.deactivated_at IS NULL AND private.basic_is_coach();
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
                    SELECT jsonb_build_object('trainer_id', w.delivered_by, 'completed', count(*)) AS x
                      FROM public.workouts w JOIN public.clients c ON c.id = w.client_id
                     WHERE c.organization_id = org AND w.date BETWEEN p_from AND p_to
                       AND w.data ->> 'status' = 'completed' AND w.delivered_by IS NOT NULL
                     GROUP BY w.delivered_by) s),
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
   WHERE m.user_id = auth.uid() AND m.deactivated_at IS NULL AND private.basic_is_coach();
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
   WHERE m.user_id = auth.uid() AND m.org_role = 'owner' AND m.deactivated_at IS NULL AND private.basic_is_coach();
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

/* ===========================================================================
 * 8. Realtime: client records never stream to a joined subscriber
 * ======================================================================== */
-- Postgres Changes authorises a join once and then streams every row change: it
-- cannot enforce row-level security per subscriber. That is how a deactivated
-- trainer kept receiving another coach's workout updates in the isolated run, so
-- every client-owned table leaves the publication here. Live updates stay a
-- per-subscriber capability to build on Realtime Authorization (private channels
-- plus realtime.messages RLS), never on a global table stream.
DO $pub$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['clients','workouts','coach_messages','referrals'] LOOP
    IF EXISTS (SELECT 1 FROM pg_publication_tables p
                WHERE p.pubname = 'supabase_realtime' AND p.schemaname = 'public'
                  AND p.tablename = name) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime DROP TABLE public.%I', name);
    END IF;
  END LOOP;
END $pub$;

-- Fail closed: the phase is not applied while a client-owned relation is still
-- published to the stream.
DO $pub_guard$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication_tables p
              WHERE p.pubname = 'supabase_realtime' AND p.schemaname = 'public'
                AND p.tablename IN ('clients','workouts','coach_messages','referrals')) THEN
    RAISE EXCEPTION 'a client-owned table is still published to Realtime'
      USING ERRCODE = '55000';
  END IF;
END $pub_guard$;

CREATE INDEX IF NOT EXISTS clients_org_location_idx ON public.clients (organization_id, location_id);
CREATE INDEX IF NOT EXISTS workouts_updated_by_idx ON public.workouts (updated_by);

COMMIT;
