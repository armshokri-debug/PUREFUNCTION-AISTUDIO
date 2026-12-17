"""Render only the new optional identity contract, not a historical migration replay."""
import json
from pathlib import Path
import runpy

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / 'supabase/proposals'
SIGNATURES = ('private.pf_workout_coach_labels(text,text[])',
              'public.pf_workout_coach_labels(text,text[])')


def transactions():
    old = runpy.run_path(str(HERE / 'stabilize-sql.py'))
    base = old['transactions']()['activate']
    if not base.startswith('BEGIN READ ONLY;') or not base.endswith('ROLLBACK;\n'):
        raise ValueError('Unexpected baseline guard')
    base = base.split('\n', 1)[1][:-len('ROLLBACK;\n')]
    proposal = old['body']('workout_coach_identity')
    undo = old['body']('workout_coach_identity_rollback')
    sources = proposal.split('$fn$')[1::2]
    if len(sources) != 2:
        raise ValueError('Unexpected identity definitions')
    exact = ''.join(old['check'](sig, src, i == 0) for i, (sig, src) in enumerate(zip(SIGNATURES, sources)))
    absent = """DO $absent$ BEGIN
      IF to_regprocedure('private.pf_workout_coach_labels(text,text[])') IS NOT NULL
        OR to_regprocedure('public.pf_workout_coach_labels(text,text[])') IS NOT NULL
      THEN RAISE EXCEPTION 'Identity contract already exists' USING ERRCODE='55000'; END IF;
    END $absent$;
"""
    security = """DO $scope$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='clients' AND rowsecurity)
         OR NOT EXISTS (SELECT FROM pg_tables WHERE schemaname='public' AND tablename='workouts' AND rowsecurity)
         OR NOT EXISTS (SELECT FROM pg_trigger WHERE tgrelid='public.workouts'::regclass
                        AND tgname='workouts_attribution' AND tgenabled IN ('O','A'))
         OR EXISTS (SELECT FROM pg_proc WHERE oid IN (
            'private.pf_workout_coach_labels(text,text[])'::regprocedure,
            'public.pf_workout_coach_labels(text,text[])'::regprocedure)
            AND provolatile <> 's')
      THEN RAISE EXCEPTION 'Identity visibility or attribution drift' USING ERRCODE='55000'; END IF;
    END $scope$;
"""
    start = "BEGIN;\nSET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';\n"
    return {'sql': start + base + absent + proposal + '\n' + exact + security + 'COMMIT;\n',
            'undo-sql': start + base + exact + security + undo + '\n' + absent + 'COMMIT;\n',
            'activate': "BEGIN READ ONLY;\nSET LOCAL statement_timeout='20s';\n" + base + exact + security + 'ROLLBACK;\n',
            'rollback': ''}


if __name__ == '__main__':
    print(json.dumps(transactions(), sort_keys=True))
