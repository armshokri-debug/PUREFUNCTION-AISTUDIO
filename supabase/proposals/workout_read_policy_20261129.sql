-- P0 optimization proposal, never auto-applied. No change to write policies,
-- grants, ownership, function definitions or stored workout history.
-- Exact production / QA predicates checked 2026-11-29.
DO $guard$
DECLARE p record;
BEGIN
 IF md5(pg_get_functiondef('private.can_manage_client(text)'::regprocedure)) <> '460251db50cbe2f2cc5e883d2d3655a8'
 OR md5(pg_get_functiondef('private.basic_is_coach()'::regprocedure)) <> '2dc661e707dafff92dbefcec0b673e8b'
 OR md5(pg_get_functiondef('private.my_client_id()'::regprocedure)) <> '641063751fc74795b049e763ace2f979'
 THEN RAISE EXCEPTION 'Reviewed ownership helper drift'; END IF;
 SELECT polcmd,polpermissive,polroles,pg_get_expr(polqual,polrelid) AS qual,polwithcheck
 INTO STRICT p FROM pg_policy WHERE polrelid='public.workouts'::regclass AND polname='workouts scoped read';
 IF p.polcmd <> 'r' OR NOT p.polpermissive OR p.polroles IS DISTINCT FROM ARRAY[(SELECT oid FROM pg_roles WHERE rolname='authenticated')]::oid[]
 OR p.polwithcheck IS NOT NULL OR p.qual IS DISTINCT FROM '(private.can_manage_client(client_id) OR (client_id = private.my_client_id()))'
 THEN RAISE EXCEPTION 'Reviewed workout read policy drift'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='public.clients'::regclass AND polname='clients scoped read'
 AND polcmd='r' AND polpermissive AND polroles=ARRAY[(SELECT oid FROM pg_roles WHERE rolname='authenticated')]::oid[]
 AND pg_get_expr(polqual,polrelid)='((( SELECT private.basic_is_coach() AS basic_is_coach) AND (coach_id = ( SELECT auth.uid() AS uid))) OR (id = ( SELECT private.my_client_id() AS my_client_id)))')
 THEN RAISE EXCEPTION 'Reviewed client read policy drift'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='public.clients'::regclass AND relrowsecurity)
 OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='public.workouts'::regclass AND relrowsecurity)
 THEN RAISE EXCEPTION 'RLS not enabled'; END IF;
END $guard$;
-- Evaluate identity once per statement, then use a set of owned client IDs
-- instead of a SECURITY DEFINER lookup for every workout row.
ALTER POLICY "workouts scoped read" ON public.workouts USING (
 ((SELECT private.basic_is_coach()) AND client_id IN (
   SELECT c.id FROM public.clients c WHERE c.coach_id=(SELECT auth.uid())
 ))
 OR client_id=(SELECT private.my_client_id())
);
