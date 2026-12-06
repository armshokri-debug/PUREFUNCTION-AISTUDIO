#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
caller="SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000002',false);"
payload='{"id":"tpl-a","scope":"week","createdAt":"2026-12-01","days":[],"name":"Concurrent edit"}'
cat > "$tmp/first.sql" <<SQL
BEGIN;
$caller
SELECT public.pf_update_template_version('tpl-a',1,'$payload');
\\! touch "$tmp/locked"
SELECT pg_sleep(2);
COMMIT;
SQL
psql -X -v ON_ERROR_STOP=1 -f "$tmp/first.sql" >"$tmp/first.log" 2>&1 &
first=$!
for _ in {1..100}; do
  [[ ! -e "$tmp/locked" ]] || break
  kill -0 "$first" || { cat "$tmp/first.log"; exit 1; }
  sleep 0.02
done
[[ -e "$tmp/locked" ]]
if psql -X -v VERBOSITY=verbose -v ON_ERROR_STOP=1 -c "$caller SELECT public.pf_update_template_version('tpl-a',1,'$payload');" >"$tmp/second.log" 2>&1; then
  echo 'FAIL: concurrent stale write succeeded'
  exit 1
fi
wait "$first"
grep -q PT409 "$tmp/second.log"
test "$(psql -XAtc "select version || ':' || (select count(*) from private.program_versions where program_id='tpl-a') from public.program_templates where id='tpl-a'")" = '2:1'
echo 'PASS: concurrent versioned updates produce one commit and one PT409'
