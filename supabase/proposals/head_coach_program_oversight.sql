-- Head Coach read-only saved drafts of active same-organization coaches. Review-only; no production application authorized.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.pf_list_trainer_programs()') AND prosecdef AND provolatile='s' AND prosrc=$expected$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'data',t.data || jsonb_build_object('id',t.id,'days',CASE WHEN jsonb_typeof(t.data->'days')='array' THEN t.data->'days' ELSE '[]'::jsonb END),'number',t.program_number,'revision',t.version,'ownerId',t.owner_id,
    'designer',CASE WHEN btrim(p.display_name) !~ '[@]' AND btrim(p.display_name) !~ '^[a-fA-F0-9-]{36}$'
      THEN nullif(btrim(p.display_name),'') END,'editable',t.owner_id=auth.uid()
  ) ORDER BY t.program_number DESC),'[]'::jsonb)
  FROM public.program_templates t LEFT JOIN public.profiles p ON p.id=t.owner_id
  WHERE private.pf_program_visible(t.owner_id,t.data)
$expected$)
    OR to_regprocedure('private.pf_is_org_owner(uuid)') IS NULL OR to_regprocedure('private.pf_org_of_user(uuid)') IS NULL
  THEN RAISE EXCEPTION 'Program oversight predecessor differs; stop' USING ERRCODE='55000'; END IF;
END $guard$;
CREATE OR REPLACE FUNCTION public.pf_list_trainer_programs() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'data',t.data || jsonb_build_object('id',t.id,'days',CASE WHEN jsonb_typeof(t.data->'days')='array' THEN t.data->'days' ELSE '[]'::jsonb END),'number',t.program_number,'revision',t.version,'ownerId',t.owner_id,
    'designer',CASE WHEN btrim(p.display_name) !~ '[@]' AND btrim(p.display_name) !~ '^[a-fA-F0-9-]{36}$'
      THEN nullif(btrim(p.display_name),'') END,'editable',t.owner_id=auth.uid()
  ) ORDER BY t.program_number DESC),'[]'::jsonb)
  FROM public.program_templates t LEFT JOIN public.profiles p ON p.id=t.owner_id
  WHERE private.pf_program_visible(t.owner_id,t.data)
    OR (coalesce(t.data#>>'{library,status}','ready')='draft'
      AND p.role='coach'
      AND private.pf_org_of_user(t.owner_id) IS NOT NULL
      AND private.pf_is_org_owner(private.pf_org_of_user(t.owner_id)))
$$;
REVOKE ALL ON FUNCTION public.pf_list_trainer_programs() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.pf_list_trainer_programs() TO authenticated;
COMMIT;
