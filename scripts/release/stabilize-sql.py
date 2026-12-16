"""Compile reversible, exact-body SQL with verification inside the transaction."""
from pathlib import Path
import hashlib
import re

ROOT = Path(__file__).resolve().parents[2] / 'supabase/proposals'
SAVE = 'public.pf_save_trainer_program(text,bigint,jsonb)'
ROSTER = ('public.pf_roster_summaries(date)', 'public.pf_client_workouts(text,date,int)')


def body(name):
    raw = (ROOT / (name + '.sql')).read_text()
    if re.findall(r'^(?:BEGIN|COMMIT);$', raw, re.M) != ['BEGIN;', 'COMMIT;']:
        raise ValueError('Unexpected SQL transaction')
    return raw.split('\nBEGIN;\n', 1)[1].rsplit('\nCOMMIT;', 1)[0]


def check(signature, source, definer):
    digest = hashlib.sha256(source.encode()).hexdigest()
    security = 'true' if definer else 'false'
    return f"""
DO $guard$
DECLARE f pg_catalog.pg_proc;
BEGIN
 SELECT * INTO STRICT f FROM pg_catalog.pg_proc WHERE oid='{signature}'::regprocedure;
 IF f.prosecdef IS DISTINCT FROM {security} OR f.proleakproof
    OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
    OR pg_get_userbyid(f.proowner) NOT IN ('postgres','supabase_admin')
    OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex') <> '{digest}'
    OR NOT has_function_privilege('authenticated',f.oid,'EXECUTE')
    OR has_function_privilege('authenticated',f.oid,'EXECUTE WITH GRANT OPTION')
    OR has_function_privilege('anon',f.oid,'EXECUTE')
    OR EXISTS (SELECT FROM aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a WHERE a.grantee=0)
 THEN RAISE EXCEPTION 'RPC definition or privilege drift'; END IF;
END $guard$;
"""


def transactions():
    old, new, reads, drop = map(body, ['trainer_program_membership_rollback',
                                      'trainer_program_membership', 'roster_read_model', 'roster_read_model_rollback'])
    before = check(SAVE, old.split('$$')[1], True)
    after = check(SAVE, new.split('$$')[1], True)
    for sig, source in zip(ROSTER, reads.split('$$')[1::2], strict=True):
        after += check(sig, source, False)
    absent = """DO $absent$ BEGIN IF to_regprocedure('public.pf_roster_summaries(date)') IS NOT NULL
      OR to_regprocedure('public.pf_client_workouts(text,date,int)') IS NOT NULL THEN
      RAISE EXCEPTION 'Unexpected roster RPC'; END IF; END $absent$;
"""
    start = "BEGIN;\nSET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';\n"
    return {'sql': start + before + absent + new + '\n' + reads + after + 'COMMIT;\n',
            'undo-sql': start + after + drop + '\n' + old + before + absent + 'COMMIT;\n',
            'activate': "BEGIN READ ONLY; SET LOCAL statement_timeout='20s';\n" + after + 'ROLLBACK;\n',
            'rollback': ''}
