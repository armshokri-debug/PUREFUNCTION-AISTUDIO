-- Test-only diagnostic for the isolated two-tenant acceptance stack.
-- Never apply this helper to Production or a customer tenant.
CREATE FUNCTION public.pf_test_client_access(p_client_id text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
'SELECT jsonb_build_object(
  ''uid'', auth.uid(),
  ''basic_is_coach'', private.basic_is_coach(),
  ''client'', (SELECT jsonb_build_object(''coach_id'',c.coach_id,''organization_id'',c.organization_id)
              FROM public.clients c WHERE c.id=p_client_id),
  ''membership'', (SELECT jsonb_build_object(''organization_id'',m.organization_id,''org_role'',m.org_role,''deactivated_at'',m.deactivated_at)
                  FROM public.org_members m WHERE m.user_id=auth.uid()),
  ''can_manage'', private.can_manage_client(p_client_id),
  ''can_read'', private.pf_can_read_client(p_client_id),
  ''policies'', (SELECT jsonb_agg(jsonb_build_object(''name'',policyname,''cmd'',cmd,''permissive'',permissive,
                    ''qual'',qual,''with_check'',with_check))
                FROM pg_catalog.pg_policies WHERE schemaname=''public'' AND tablename=''clients'')
)';
REVOKE ALL ON FUNCTION public.pf_test_client_access(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_test_client_access(text) TO authenticated;
