DO $qa$
<<qa>>
DECLARE head_id uuid; head_email text; other_id uuid; other_email text; client_id text; original_data jsonb; before_workouts bigint; before_templates bigint; client_uid uuid;
BEGIN
 IF EXISTS(SELECT 1 FROM private.settings WHERE key='coach_email') THEN RAISE EXCEPTION 'QA head fixture collision'; END IF;
 SELECT u.id,u.email INTO STRICT head_id,head_email FROM auth.users u JOIN public.profiles p ON p.id=u.id JOIN private.coach_allowlist a ON a.email=lower(u.email) WHERE p.role='coach' AND u.email_confirmed_at IS NOT NULL AND EXISTS(SELECT 1 FROM public.clients c WHERE c.coach_id=u.id) ORDER BY u.id LIMIT 1;
 SELECT u.id,u.email INTO STRICT other_id,other_email FROM auth.users u JOIN public.profiles p ON p.id=u.id JOIN private.coach_allowlist a ON a.email=lower(u.email) WHERE p.role='coach' AND u.id<>head_id AND u.email_confirmed_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.clients c WHERE c.coach_id=u.id) AND NOT EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.coach_id=u.id AND j.status<>'completed') ORDER BY u.id LIMIT 1;
 SELECT c.id,c.data INTO STRICT client_id,original_data FROM public.clients c WHERE c.coach_id=head_id AND NOT EXISTS(SELECT 1 FROM private.client_deletion_jobs j WHERE j.client_id=c.id) AND NOT EXISTS(SELECT 1 FROM private.client_deletion_leases l WHERE l.client_id=c.id AND l.expires_at>clock_timestamp()) LIMIT 1;
 SELECT count(*) INTO before_workouts FROM public.workouts w WHERE w.client_id=qa.client_id;
 INSERT INTO public.program_templates(id,owner_id,data) VALUES('pf-team-qa-template-78',other_id,jsonb_build_object('id','pf-team-qa-template-78','name','QA team program','scope','week','createdAt','2026-11-30T00:00:00Z','days','[]'::jsonb));
 SELECT count(*) INTO before_templates FROM public.program_templates t WHERE t.owner_id=other_id;
 PERFORM set_config('pf.qa.head_id',head_id::text,true);
 PERFORM set_config('pf.qa.other_id',other_id::text,true);
 PERFORM set_config('pf.qa.client_id',client_id,true);
 INSERT INTO private.settings(key,value) VALUES('coach_email',head_email);
 PERFORM set_config('request.jwt.claim.sub',other_id::text,true);
 BEGIN PERFORM public.pf_coach_team_directory(); RAISE EXCEPTION 'non-head directory allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM public.pf_transfer_team_client(client_id,head_id,other_id); RAISE EXCEPTION 'non-head transfer allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN PERFORM public.pf_manage_team_coach(head_id,'rename','bad'); RAISE EXCEPTION 'non-head edit allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 IF jsonb_array_length(public.pf_coach_team_directory())<2 THEN RAISE EXCEPTION 'directory missing coaches'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(public.pf_coach_team_directory()) x CROSS JOIN LATERAL jsonb_array_elements(x->'templates') t WHERE x->>'coach_id'=other_id::text AND t->>'id'='pf-team-qa-template-78') THEN RAISE EXCEPTION 'designer attribution missing'; END IF;
 BEGIN PERFORM public.pf_manage_team_coach(head_id,'archive',NULL); RAISE EXCEPTION 'head archive allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 IF NOT public.pf_manage_team_coach(other_id,'rename','QA coach') THEN RAISE EXCEPTION 'rename failed'; END IF;
 IF NOT public.pf_transfer_team_client(client_id,head_id,other_id) THEN RAISE EXCEPTION 'transfer failed'; END IF;
 IF EXISTS(SELECT 1 FROM public.clients c WHERE c.id=qa.client_id AND (c.coach_id<>other_id OR c.data IS DISTINCT FROM original_data))
 OR NOT EXISTS(SELECT 1 FROM public.coach_client_assignments a WHERE a.client_id=qa.client_id AND a.coach_id=other_id)
 OR EXISTS(SELECT 1 FROM public.coach_client_assignments a WHERE a.client_id=qa.client_id AND a.coach_id<>other_id)
 THEN RAISE EXCEPTION 'ownership/assignment drift'; END IF;
 IF private.can_manage_client(client_id) THEN RAISE EXCEPTION 'old coach access remains'; END IF;
 BEGIN PERFORM public.pf_manage_team_coach(other_id,'archive',NULL); RAISE EXCEPTION 'archive with client allowed'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM set_config('request.jwt.claim.sub',other_id::text,true);
 IF NOT private.can_manage_client(client_id) THEN RAISE EXCEPTION 'new coach denied'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 IF public.pf_deletion_lease_acquire(client_id,head_id,'c0000000-0000-4000-8000-000000000080')<>'forbidden' THEN RAISE EXCEPTION 'old owner deletion lease'; END IF;
 IF public.pf_deletion_lease_acquire(client_id,other_id,'c0000000-0000-4000-8000-000000000080')<>'acquired' THEN RAISE EXCEPTION 'lease setup failed'; END IF;
 BEGIN PERFORM public.pf_transfer_team_client(client_id,other_id,head_id); RAISE EXCEPTION 'transfer during deletion allowed'; EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL; END;
 PERFORM public.pf_deletion_lease_release(client_id,'c0000000-0000-4000-8000-000000000080');
 PERFORM public.pf_transfer_team_client(client_id,other_id,head_id);
 IF (SELECT count(*) FROM public.workouts w WHERE w.client_id=qa.client_id)<>before_workouts THEN RAISE EXCEPTION 'workouts lost'; END IF;
 PERFORM public.pf_manage_team_coach(other_id,'archive',NULL);
 PERFORM set_config('request.jwt.claim.sub',other_id::text,true);
 IF private.basic_is_coach() OR private.has_profile() THEN RAISE EXCEPTION 'archived coach retains access'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_team_coach(other_id,'restore',NULL);
 PERFORM set_config('request.jwt.claim.sub',other_id::text,true);
 IF NOT private.basic_is_coach() THEN RAISE EXCEPTION 'restore denied'; END IF;
 PERFORM set_config('request.jwt.claim.sub',head_id::text,true);
 PERFORM public.pf_manage_team_coach(other_id,'remove',NULL);
 IF NOT EXISTS(SELECT 1 FROM auth.users WHERE id=other_id) OR (SELECT count(*) FROM public.program_templates WHERE owner_id=other_id)<>before_templates THEN RAISE EXCEPTION 'removal deleted data'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(public.pf_coach_team_directory()) x WHERE x->>'coach_id'=other_id::text AND x->>'team_role'='removed_coach') THEN RAISE EXCEPTION 'removed coach not in history'; END IF;
 IF has_function_privilege('anon','public.pf_coach_team_directory()','execute') OR has_function_privilege('anon','public.pf_manage_team_coach(uuid,text,text)','execute') OR has_function_privilege('anon','public.pf_transfer_team_client(text,uuid,uuid)','execute') THEN RAISE EXCEPTION 'anonymous RPC access'; END IF;
 PERFORM public.pf_manage_team_coach(other_id,'restore',NULL);
END $qa$;
-- Exercise actual authenticated RLS and invoker trigger, not only helper predicates.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub',current_setting('pf.qa.head_id'),true);
DO $rls$
DECLARE cid text:=current_setting('pf.qa.client_id'); old_id uuid:=current_setting('pf.qa.head_id')::uuid; new_id uuid:=current_setting('pf.qa.other_id')::uuid;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.clients WHERE id=cid) THEN RAISE EXCEPTION 'head own roster missing'; END IF;
 BEGIN UPDATE public.clients SET coach_id=new_id WHERE id=cid; RAISE EXCEPTION 'direct owner change allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 IF EXISTS(SELECT 1 FROM public.program_templates WHERE id='pf-team-qa-template-78') THEN RAISE EXCEPTION 'head gained broad template table access'; END IF;
 IF NOT public.pf_transfer_team_client(cid,old_id,new_id) THEN RAISE EXCEPTION 'authenticated transfer denied'; END IF;
 IF EXISTS(SELECT 1 FROM public.clients WHERE id=cid) OR EXISTS(SELECT 1 FROM public.workouts WHERE client_id=cid) THEN RAISE EXCEPTION 'old owner RLS leak'; END IF;
 PERFORM set_config('request.jwt.claim.sub',new_id::text,true);
 IF NOT EXISTS(SELECT 1 FROM public.clients WHERE id=cid) OR NOT EXISTS(SELECT 1 FROM public.program_templates WHERE id='pf-team-qa-template-78') THEN RAISE EXCEPTION 'new owner RLS denied'; END IF;
 BEGIN UPDATE public.clients SET coach_id=old_id WHERE id=cid; RAISE EXCEPTION 'coach direct transfer allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $rls$;
RESET ROLE;
SELECT 'PASS: head scope, rename, client transfer, old/new scope, deletion lease exclusion, archive/restore/remove, preserve workouts/templates/Auth' AS result;
