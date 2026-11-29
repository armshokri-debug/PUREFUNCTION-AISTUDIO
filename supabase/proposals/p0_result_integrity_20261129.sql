-- Reviewed P0 proposal. Never automatically apply to Production.
DO $pf_integrity$
DECLARE r record; fn regprocedure; before_ddl text; next_ddl text; actual_ddl text; old_owner oid; old_acl aclitem[]; old_cfg text[]; old_sec boolean;
BEGIN
 FOR r IN SELECT * FROM (VALUES
 ('public.save_workout_results_secure(text,text,timestamptz,jsonb)',
  'caef63a80dfed45a696054f50225fa1e',
  $old$IF (p_results ? 'status') AND (p_results->>'status') NOT IN ('planned','completed','missed') THEN$old$,
  $new$IF jsonb_typeof(p_results->'status') IS DISTINCT FROM 'string' OR (p_results->>'status') NOT IN ('planned','completed','missed') THEN$new$,
  $old2$-- All prescribed set numbers must match, and each set has only the logging fields.$old2$,
  $new2$-- Reject duplicate or omitted set numbers, including repeated valid numbers.
   IF (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
      IS DISTINCT FROM
      (SELECT jsonb_agg(s.value->'setNumber' ORDER BY s.value->'setNumber') FROM jsonb_array_elements(b->'loggedSets') s)
      OR (SELECT count(DISTINCT s.value->'setNumber') FROM jsonb_array_elements(patch->'loggedSets') s)
         <> jsonb_array_length(patch->'loggedSets') THEN
     RAISE EXCEPTION 'Set numbers must match prescription exactly' USING ERRCODE='22023';
   END IF;
   -- All prescribed set numbers must match, and each set has only the logging fields.$new2$),
 ('public.pf_publish_posture_review(text,text)',
  '994dc7e8a6c6b328fbaa276de028e4c7',
  $old$doc->>'summaryApprovedByCoach' <> 'true'$old$,
  $new$doc->>'summaryApprovedByCoach' IS DISTINCT FROM 'true'$new$,
  $old2$chosen->>'summaryApprovedByCoach' <> 'true'$old2$,
  $new2$chosen->>'summaryApprovedByCoach' IS DISTINCT FROM 'true'$new2$)
 ) AS v(signature,expected_hash,old1,new1,old2,new2)
 LOOP
   fn:=to_regprocedure(r.signature);
   IF fn IS NULL THEN RAISE EXCEPTION 'Missing function: %',r.signature; END IF;
   SELECT pg_get_functiondef(oid),proowner,proacl,proconfig,prosecdef
      INTO before_ddl,old_owner,old_acl,old_cfg,old_sec FROM pg_proc WHERE oid=fn;
   IF NOT old_sec OR NOT ('search_path=""'=ANY(old_cfg)) THEN RAISE EXCEPTION 'Unexpected function security configuration: %',r.signature; END IF;
   IF md5(before_ddl)<>r.expected_hash THEN
     IF md5(replace(replace(before_ddl,r.new1,r.old1),r.new2,r.old2))=r.expected_hash THEN CONTINUE; END IF;
     RAISE EXCEPTION 'Source drift: %',r.signature;
   END IF;
   IF (length(before_ddl)-length(replace(before_ddl,r.old1,'')))/length(r.old1)<>1 OR
      (length(before_ddl)-length(replace(before_ddl,r.old2,'')))/length(r.old2)<>1
      THEN RAISE EXCEPTION 'Unexpected patch location: %',r.signature; END IF;
   next_ddl:=replace(replace(before_ddl,r.old1,r.new1),r.old2,r.new2);
   EXECUTE next_ddl;
   SELECT pg_get_functiondef(oid) INTO actual_ddl FROM pg_proc WHERE oid=fn;
   IF actual_ddl IS DISTINCT FROM next_ddl OR EXISTS(SELECT 1 FROM pg_proc WHERE oid=fn AND (proowner IS DISTINCT FROM old_owner OR proacl IS DISTINCT FROM old_acl OR proconfig IS DISTINCT FROM old_cfg OR prosecdef IS DISTINCT FROM old_sec)) THEN
     RAISE EXCEPTION 'Function metadata or body drift: %',r.signature;
   END IF;
 END LOOP;
END
$pf_integrity$;
