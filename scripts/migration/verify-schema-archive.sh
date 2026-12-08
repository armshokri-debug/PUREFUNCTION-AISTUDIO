#!/usr/bin/env bash
# Private acceptance; invoke from a reviewed release checkout, never CI.
set -euo pipefail
umask 077
die() { printf 'BLOCKED: %s\n' "$*" >&2; exit 1; }
[[ $# -eq 6 ]] || die 'usage: verify-schema-archive.sh ARTIFACT_DIR AGE_IDENTITY RUN_ID EXPORT_SHA CHECKOUT_SHA SUITE'
artifact="$(cd "$1" && pwd -P)"; identity="$2"; run_id="$3"; source_sha="$4"; checkout_sha="$5"; suite="$6"
[[ "$run_id" =~ ^[0-9]+$ && "$source_sha" =~ ^[0-9a-f]{40}$ && "$checkout_sha" =~ ^[0-9a-f]{40}$ ]] || die 'invalid immutable identifiers'
case "$suite" in phase1|phase4|schema|coach-client|invite|reinvite) ;; *) die 'unknown suite';; esac
for cmd in git node npm psql pg_restore age tar supabase docker; do command -v "$cmd" >/dev/null || die "missing $cmd"; done
root="$(git rev-parse --show-toplevel)"; cd "$root"
[[ "$(git rev-parse HEAD)" == "$checkout_sha" && -z "$(git status --porcelain --untracked-files=no)" ]] || die 'wrong or modified checkout'
[[ -r "$identity" && -r "$artifact/pf-schema-only.tar.age" && -r "$artifact/pf-schema-receipt.json" ]] || die 'missing artifact or identity'
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]] || die 'Node 22 required'
pg_restore --version | grep -Eq ' 17\.' || die 'PostgreSQL 17 client required'
supabase --version | grep -Eq '(^|[^0-9])3\.2\.0($|[^0-9])' || die 'Supabase CLI 3.2.0 required'
case "$suite" in
phase4)
  [[ "${CI:-}" != true && "${GITHUB_ACTIONS:-}" != true ]] || die 'private archive checks do not run in CI'
  [[ "${PF_OFFLINE_REHEARSAL:-}" == yes ]] || die 'use a dedicated network-isolated rehearsal host'
  [[ -z "${DOCKER_HOST:-}" ]] || die 'unset DOCKER_HOST and select a local Docker context'
  docker_endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null)" || die 'Docker context unavailable'
  [[ "$docker_endpoint" == unix:///* ]] || die 'local Docker socket required'
  ;;
schema) ;;
*) [[ -d node_modules ]] || die 'install locked dependencies before decrypting';;
esac
docker info >/dev/null 2>&1 || die 'local Docker unavailable'
export RUNNER_TEMP="$(mktemp -d "${TMPDIR:-/tmp}/pf-schema-verify.XXXXXXXX")"
project="pf-schema-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(5).toString("hex"))')"
started=0
cleanup() { local rc=$?; trap - EXIT; if [[ "$started" == 1 ]]; then (cd "$RUNNER_TEMP/stack" && supabase stop --no-backup --project-id "$project") >/dev/null 2>&1 || { printf 'BLOCKED: local cleanup failed for %s\n' "$project" >&2; rc=1; }; fi; rm -rf -- "$RUNNER_TEMP"; exit "$rc"; }
trap cleanup EXIT; trap 'exit 130' INT; trap 'exit 143' TERM
age -d -i "$identity" -o "$RUNNER_TEMP/archive.tar" "$artifact/pf-schema-only.tar.age"
tar -tf "$RUNNER_TEMP/archive.tar" > "$RUNNER_TEMP/members"
node - "$RUNNER_TEMP/members" <<'NODE'
const fs=require('node:fs');const a=fs.readFileSync(process.argv[2],'utf8').trim().split(/\r?\n/).sort();if(JSON.stringify(a)!==JSON.stringify(['pf-schema-only.dump','pf-schema-only.list']))process.exit(1);
NODE
tar -xOf "$RUNNER_TEMP/archive.tar" pf-schema-only.dump > "$RUNNER_TEMP/pf-schema-only.dump"
tar -xOf "$RUNNER_TEMP/archive.tar" pf-schema-only.list > "$RUNNER_TEMP/source.list"
node - "$artifact/pf-schema-receipt.json" "$RUNNER_TEMP/pf-schema-only.dump" "$run_id" "$source_sha" <<'NODE'
const fs=require('node:fs'),crypto=require('node:crypto');const [file,dump,run,sha]=process.argv.slice(2),r=JSON.parse(fs.readFileSync(file,'utf8'));if(String(r.runId)!==run||r.commit!==sha||r.encrypted!=='age'||r.containsData!==false||JSON.stringify(r.scope)!==JSON.stringify(['public','private'])||crypto.createHash('sha256').update(fs.readFileSync(dump)).digest('hex')!==r.sha256)process.exit(1);
NODE
pg_restore -l "$RUNNER_TEMP/pf-schema-only.dump" > "$RUNNER_TEMP/actual.list"
cmp -s "$RUNNER_TEMP/source.list" "$RUNNER_TEMP/actual.list" || die 'archive listing mismatch'
if grep -Eq '^[0-9]+;.* (TABLE DATA|MATERIALIZED VIEW DATA|SEQUENCE SET|BLOB|BLOBS|LARGE OBJECT) ' "$RUNNER_TEMP/actual.list"; then die 'archive contains data'; fi
rm -f -- "$RUNNER_TEMP/archive.tar" "$RUNNER_TEMP/source.list"
mkdir "$RUNNER_TEMP/stack"
(
cd "$RUNNER_TEMP/stack"; supabase init >/dev/null
node - "$project" <<'NODE'
const fs=require('node:fs'),p='supabase/config.toml',id=process.argv[2];let t=fs.readFileSync(p,'utf8');if(!/^project_id\s*=.*$/m.test(t))process.exit(1);t=t.replace(/^project_id\s*=.*$/m,()=> 'project_id = "'+id+'"');t=t.replace(/^(\s*)(port|shadow_port|inspector_port)\s*=\s*(\d+)\s*$/gm,(_,pad,key,n)=>pad+key+' = '+(Number(n)+200));fs.writeFileSync(p,t,{mode:0o600});
NODE
)
started=1
(cd "$RUNNER_TEMP/stack" && supabase start > "$RUNNER_TEMP/start.log" 2>&1) || die 'isolated Supabase startup failed'
(cd "$RUNNER_TEMP/stack" && supabase status -o json > "$RUNNER_TEMP/pf-local-status.json")

set -euo pipefail
local_db="$(node -e "let s=require(process.env.RUNNER_TEMP+'/pf-local-status.json'); console.log(s.DB_URL||s.db_url||'')")"
node -e "const u=new URL(process.argv[1]);if(!['localhost','127.0.0.1'].includes(u.hostname))process.exit(1)" "$local_db"
psql "$local_db" -X -v ON_ERROR_STOP=1 -c 'CREATE SCHEMA IF NOT EXISTS private;' >/dev/null
pg_restore -l "$RUNNER_TEMP/pf-schema-only.dump" > "$RUNNER_TEMP/pf-ddl.list"
awk '!/^[0-9]+;.* SCHEMA - (public|private) /' "$RUNNER_TEMP/pf-ddl.list" > "$RUNNER_TEMP/pf-ddl-filtered.list"
if ! pg_restore --dbname="$local_db" --no-owner --exit-on-error --single-transaction \
  --use-list="$RUNNER_TEMP/pf-ddl-filtered.list" "$RUNNER_TEMP/pf-schema-only.dump" \
  >/dev/null 2>"$RUNNER_TEMP/pf-restore-error.log"; then
  echo 'BLOCKED: isolated restore failed'
  if grep -qi 'already exists' "$RUNNER_TEMP/pf-restore-error.log"; then echo 'Category: schema collision'
  elif grep -qi 'does not exist' "$RUNNER_TEMP/pf-restore-error.log"; then echo 'Category: missing local dependency'
  elif grep -qi 'permission denied' "$RUNNER_TEMP/pf-restore-error.log"; then echo 'Category: local role/permission mismatch'
  else echo 'Category: other incompatibility'; fi
  exit 1
fi
tables="$(psql "$local_db" -X -At -c "select count(*) from pg_tables where schemaname='public'")"
funcs="$(psql "$local_db" -X -At -c "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private')")"
policies="$(psql "$local_db" -X -At -c "select count(*) from pg_policies where schemaname='public'")"
test "$tables" -ge 18
test "$funcs" -ge 43
test "$policies" -ge 46
rls="$(psql "$local_db" -X -At -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relrowsecurity")"
test "$rls" -ge 17
echo "PASS: isolated real schema restored (tables=$tables, functions=$funcs, policies=$policies, rls_tables=$rls)"
rm -f -- "$RUNNER_TEMP/pf-schema-only.dump" "$RUNNER_TEMP/actual.list" "$RUNNER_TEMP/pf-ddl.list" "$RUNNER_TEMP/pf-ddl-filtered.list"
if [[ "$suite" == schema ]]; then echo 'PASS private schema-only acceptance'; exit 0; fi
if [[ "$suite" == phase4 ]]; then
  for migration in platform/sql/clean-target.sql supabase/qa/phase1/phase4-schema.sql; do
    # SQL diagnostics may contain captured DDL or configuration identifiers.
    if ! psql "$local_db" -X -v ON_ERROR_STOP=1 -f "$migration" >"$RUNNER_TEMP/phase4.log" 2>&1; then
      die "private compatibility failed at $migration"
    fi
  done
  printf 'PASS private Phase 4 compatibility: source_run=%s source_sha=%s checkout_sha=%s\n' "$run_id" "$source_sha" "$checkout_sha"
  exit 0
fi
set -euo pipefail
local_db="$(node -e "let s=require(process.env.RUNNER_TEMP+'/pf-local-status.json'); console.log(s.DB_URL||s.db_url||'')")"
node -e "const u=new URL(process.argv[1]);if(!['localhost','127.0.0.1'].includes(u.hostname))process.exit(1)" "$local_db"
existing="$(psql "$local_db" -X -tA -c "select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth' and c.relname='users' and t.tgname='on_auth_user_created' and not t.tgisinternal")"
if [[ "$existing" != '0' ]]; then
  echo 'BLOCKED: local auth hook exists unexpectedly; refuse to overwrite it'
  exit 1
fi
# The real Production trigger lives on auth.users, outside the public/private
# schema-only dump. Mirror only its verified DDL into ephemeral Docker.
psql "$local_db" -X -v ON_ERROR_STOP=1 -c \
  'CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION private.on_auth_user_created();' >/dev/null
echo 'PASS: cross-schema auth.users profile trigger reattached in isolated Docker'
case "$suite" in
phase1)
set -euo pipefail
local_db="$(node -e 'let s=require(process.env.RUNNER_TEMP+"/pf-local-status.json"); const url=s.DB_URL||s.db_url; if(!["localhost","127.0.0.1"].includes(new URL(url).hostname))process.exit(1); process.stdout.write(url)')"
# Replicate the verified Production publication membership first, so the
# migration is proved to remove it rather than to start without it.
psql "$local_db" -X -v ON_ERROR_STOP=1 <<'SQL'
GRANT USAGE ON SCHEMA public, private TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.clients, public.workouts TO authenticated;
GRANT SELECT ON public.profiles TO authenticated;
GRANT EXECUTE ON FUNCTION private.can_manage_client(text), private.my_client_id(), private.basic_is_coach(), public.save_workout_results_secure(text,text,timestamptz,jsonb) TO authenticated;
DO $pub$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['clients','workouts','coach_messages','referrals'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname='supabase_realtime' AND p.schemaname='public' AND p.tablename=name) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', name);
    END IF;
  END LOOP;
END $pub$;
SQL
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coaching_intelligence_phase1.sql
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coaching_intelligence_phase1_realtime.sql
# The schema-only app export excludes Storage policies. Restore just
# the approved expressions for the supported private buckets.
awk '/^CREATE POLICY / && / ON storage.objects /' supabase/qa/phase1/baseline_fixture.sql |
  psql "$local_db" -X -v ON_ERROR_STOP=1
psql "$local_db" -X -c "NOTIFY pgrst,'reload schema'" >/dev/null
node --import tsx scripts/migration/phase1-supabase-acceptance.mjs "$RUNNER_TEMP/pf-local-status.json"
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coaching_intelligence_phase1_realtime_rollback.sql
test "$(psql "$local_db" -X -Atc "select count(*) from pg_trigger where tgname in ('clients_live','workouts_live','coach_messages_live','referrals_live')")" = '0'
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coaching_intelligence_phase1_realtime.sql
test "$(psql "$local_db" -X -Atc "select count(*) from pg_trigger where tgname in ('clients_live','workouts_live','coach_messages_live','referrals_live')")" = '4'
echo 'PASS live delivery rollback and reapplication on the isolated stack'
;;
coach-client)
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/postgrest_pt409_stale_conflicts.sql >/dev/null
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/p0_result_integrity_20261129.sql >/dev/null
psql "$local_db" -X -v ON_ERROR_STOP=1 -c "NOTIFY pgrst,'reload schema'" >/dev/null
node --import tsx scripts/migration/coach-client-isolation.mjs "$RUNNER_TEMP/pf-local-status.json"
;;
invite)
psql "$local_db" -X -v ON_ERROR_STOP=1 -c "NOTIFY pgrst,'reload schema'" >/dev/null
node scripts/migration/coach-client-isolation.mjs "$RUNNER_TEMP/pf-local-status.json"
node --import tsx scripts/migration/invite-flow-integration.ts "$RUNNER_TEMP/pf-local-status.json"
;;
reinvite)
psql "$local_db" -X -v ON_ERROR_STOP=1 -f supabase/proposals/coach_removed_reinvite.sql >/dev/null
psql "$local_db" -X -v ON_ERROR_STOP=1 -c "NOTIFY pgrst,'reload schema'" >/dev/null
node scripts/migration/coach-removed-reinvite.mjs "$RUNNER_TEMP/pf-local-status.json"
;;
esac
printf 'PASS private archive acceptance: suite=%s source_run=%s source_sha=%s checkout_sha=%s\n' "$suite" "$run_id" "$source_sha" "$checkout_sha"
