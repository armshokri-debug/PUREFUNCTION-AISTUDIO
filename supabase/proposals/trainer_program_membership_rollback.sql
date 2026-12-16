-- Roll back the membership fix to the deployed definition, byte for byte.
-- Data is untouched: memberships created by the fix are retained, because
-- removing them could strand a trainer's own programs. Only the function body
-- returns to its previous authorization rule.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
CREATE OR REPLACE FUNCTION public.pf_save_trainer_program(p_id text,p_version bigint,p_data jsonb) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  rev bigint;
  d jsonb := p_data->'library';
BEGIN
  IF NOT coalesce(private.basic_is_coach(),false) OR private.pf_org_of_user(auth.uid()) IS NULL THEN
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
      ON CONFLICT (id) DO NOTHING RETURNING version INTO rev;
  ELSE
    UPDATE public.program_templates SET data=p_data WHERE id=p_id AND owner_id=auth.uid() AND version=p_version
      RETURNING version INTO rev;
  END IF;
  IF rev IS NULL THEN RAISE EXCEPTION 'Program changed or is unavailable. Reload programs.' USING ERRCODE='40001'; END IF;
  RETURN rev;
END $$;
NOTIFY pgrst, 'reload schema';
COMMIT;
