#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ ${1:-} != --contabo ]]; then
    [[ $# -eq 0 && $(uname -s) == Darwin ]] || { echo 'STOP: run on the Mac that already has Contabo SSH access'; exit 1; }
    host=armin@66.94.122.150
    key="$HOME/.ssh/purefunction_contabo_v2"
    [[ -f "$key" ]] || { echo 'STOP: existing Contabo SSH identity missing'; exit 1; }
    tmp=$(mktemp -d)
    trap 'rm -rf -- "$tmp"' EXIT
    known="$tmp/known_hosts"
    while IFS= read -r line; do
        [[ "$line" != \#* ]] || continue
        fp=$(printf '%s\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '/ED25519/ {print $2}') || continue
        if [[ "$fp" == SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc ]]; then
            printf '%s\n' "$line" >> "$known"
        fi
    done < <(ssh-keygen -F 66.94.122.150 -f "$HOME/.ssh/known_hosts" 2>/dev/null || true)
    [[ -s "$known" ]] || { echo 'STOP: pinned Contabo host key absent from Mac known_hosts'; exit 1; }
    opts=(-4 -i "$key" -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
        -o "UserKnownHostsFile=$known" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519
        -o UpdateHostKeys=no -o ControlPath=none -o ConnectTimeout=15 -o ServerAliveInterval=20 -o ServerAliveCountMax=6)
    remote=$(ssh "${opts[@]}" "$host" 'umask 077; mktemp "$HOME/pf-transfer/.migration-rehearsal.XXXXXXXX"')
    [[ "$remote" =~ ^/home/armin/pf-transfer/\.migration-rehearsal\.[[:alnum:]]{8}$ ]] || { echo 'STOP: unexpected remote staging path'; exit 1; }
    trap 'ssh "${opts[@]}" "$host" "rm -f -- $remote" >/dev/null 2>&1 || true; rm -rf -- "$tmp"' EXIT
    scp -q "${opts[@]}" "$0" "$host:$remote"
    ssh "${opts[@]}" -tt "$host" "bash $remote --contabo"
    exit
fi

[[ $# -eq 1 && $(hostname -s) == vmi3804544 && $(id -un) == armin && -n ${SSH_CONNECTION:-} ]]
sudo -v
export LC_ALL=C
base="$HOME/pf-transfer/migration-20261204"
snapshot="$base/source.tar.age"
checksum="$base/SHA256SUMS.encrypted"
identity="$base/age-key.txt"
cd "$HOME/pf-backend"
work=$(mktemp -d /dev/shm/pf-contabo-rehearsal.XXXXXXXX)
created=0
container="pf-migration-rehearsal-${work##*.}"
phase='snapshot verification'
cleanup() {
    code=$?
    if ((created)); then
        if ! sudo docker rm -f -v "$container" >/dev/null 2>&1; then
            echo "STOP: isolated container cleanup failed for $container"
            code=1
        fi
    fi
    rm -rf -- "$work"
    if ((code)); then
        echo "STOP: rehearsal did not complete during $phase"
    fi
    exit "$code"
}
trap cleanup EXIT
for file in "$snapshot" "$checksum" "$identity"; do
    [[ -f "$file" && ! -L "$file" && -O "$file" ]]
done
read -r expected recorded extra < "$checksum"
[[ "$expected" =~ ^[0-9a-f]{64}$ && "$recorded" == "$snapshot" && -z "$extra" ]]
seen=$(sha256sum -- "$snapshot")
[[ "${seen%% *}" == "$expected" ]]
cat > "$work/unpack.py" <<'PY'
import hashlib
from pathlib import Path
import re
import shutil
import sys
import tarfile

root = Path(sys.argv[1])
limit = 268435456
limits = {'source.dump': limit, 'source.toc': 4 * 1024**2, 'SHA256SUMS': 4096}
seen = set()
with tarfile.open(fileobj=sys.stdin.buffer, mode='r|') as archive:
    for member in archive:
        if not member.isreg() or member.name not in limits or member.name in seen:
            sys.exit('STOP: unexpected snapshot archive member')
        if not 0 < member.size <= limits[member.name]:
            sys.exit('STOP: snapshot archive member exceeded size limits')
        with archive.extractfile(member) as src, (root / member.name).open('xb') as dst:
            shutil.copyfileobj(src, dst)
        seen.add(member.name)
    # Consume the age stream to EOF so age authenticates the final encrypted block.
    while sys.stdin.buffer.read(65536):
        pass
if seen != limits.keys():
    sys.exit('STOP: incomplete snapshot archive')
raw = (root / 'SHA256SUMS').read_text(encoding='ascii').splitlines()
rows = [re.fullmatch(r'([a-f0-9]{64})  (source\.(?:dump|toc))', line) for line in raw]
if len(rows) != 2 or not all(rows) or {m[2] for m in rows} != {'source.dump', 'source.toc'}:
    sys.exit('STOP: invalid internal snapshot manifest')
for match in rows:
    with (root / match[2]).open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != match[1]:
            sys.exit('STOP: internal snapshot checksum mismatch')
PY
age -d -i "$identity" "$snapshot" | python3 "$work/unpack.py" "$work" >"$work/unpack.log" 2>&1
echo 'PASS: ciphertext SHA-256, age authentication, archive members and inner checksums'

phase='isolated cluster startup'
db=$(sudo docker compose ps -q db)
[[ "$db" =~ ^[0-9a-f]{12,64}$ ]]
image=$(sudo docker inspect --format '{{.Image}}' "$db")
[[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
bootstrap=$(sudo docker exec "$db" psql -XqAt -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -c 'SELECT rolname FROM pg_roles WHERE oid=10 AND rolsuper')
[[ "$bootstrap" == supabase_admin ]]
sudo docker run --pull=never -d --name "$container" --network none --user postgres \
    --memory=2g --cpus=2 --entrypoint /bin/sh "$image" -c 'while :; do sleep 60; done' >/dev/null
created=1
isolation=$(sudo docker inspect --format '{{.HostConfig.NetworkMode}} {{len .HostConfig.Binds}} {{len .HostConfig.PortBindings}}' "$container")
[[ "$isolation" == 'none 0 0' ]]
dx() { sudo docker exec -i "$container" "$@"; }
dx sh -eu -c 'b=$(pg_config --bindir); "$b/initdb" -D /tmp/pf-restore-data -U supabase_admin --auth-local=trust --auth-host=reject; "$b/pg_ctl" -D /tmp/pf-restore-data -l /tmp/pf-restore.log -o "-c listen_addresses= -c unix_socket_directories=/tmp -c shared_preload_libraries=pg_stat_statements,pg_net,pg_cron -c cron.launch_active_jobs=off" -w start' >"$work/init.log" 2>&1
echo 'PASS: disposable PostgreSQL uses the Contabo image and has no network or production mounts'

phase='clone of destination roles and schema'
# Extract only role definitions without password hashes and a schema-only archive.
sudo docker exec "$db" pg_dumpall -U supabase_admin --roles-only --no-role-passwords 2>"$work/roles-source.log" |
    python3 -c 'import sys; s=sys.stdin.buffer.readlines(); a=[i for i,l in enumerate(s) if l.strip() in (b"CREATE ROLE supabase_admin;", b"CREATE ROLE \"supabase_admin\";")]; assert len(a)==1; sys.stdout.buffer.writelines(l for i,l in enumerate(s) if i!=a[0])' |
    dx psql -X -h /tmp -U supabase_admin -d template1 -v ON_ERROR_STOP=1 >"$work/roles.log" 2>&1
sudo docker exec "$db" pg_dump -U supabase_admin -d postgres --schema-only --format=custom --lock-wait-timeout=10000 \
    >"$work/target-schema.dump" 2>"$work/schema-source.log"
test -s "$work/target-schema.dump"
dx pg_restore -h /tmp -U supabase_admin -d postgres --section=pre-data --exit-on-error \
    <"$work/target-schema.dump" >"$work/pre-data.log" 2>&1
echo 'PASS: destination pre-data schema and roles restored in isolation'

phase='snapshot data and constraints restore'
dx pg_restore -h /tmp -U supabase_admin -d postgres --data-only --single-transaction --exit-on-error \
    <"$work/source.dump" >"$work/data.log" 2>&1
dx pg_restore -h /tmp -U supabase_admin -d postgres --section=post-data --exit-on-error \
    <"$work/target-schema.dump" >"$work/post-data.log" 2>&1
echo 'PASS: snapshot data imported; destination constraints, indexes, policies and triggers installed'

phase='integrity reconciliation'
cat > "$work/count.py" <<'PY'
import re
import sys
header = re.compile(rb'COPY ([a-z0-9_]+)\.([a-z0-9_]+) \(.*\) FROM stdin;\n')
counts = {}
current = None
for line in sys.stdin.buffer:
    if current is not None:
        if line == b'\\.\n':
            current = None
        else:
            counts[current] += 1
        continue
    if line.startswith(b'COPY '):
        found = header.fullmatch(line)
        if not found:
            sys.exit('STOP: unexpected COPY header')
        current = tuple(x.decode('ascii') for x in found.groups())
        if current in counts:
            sys.exit('STOP: repeated COPY entry')
        counts[current] = 0
required = {('auth', 'users'), ('auth', 'identities'), ('public', 'clients'),
            ('public', 'workouts'), ('private', 'settings'), ('storage', 'buckets'), ('storage', 'objects')}
if current is not None or not required <= counts.keys() or ('public', 'messages') in counts:
    sys.exit('STOP: incomplete or unexpected COPY inventory')
print('BEGIN READ ONLY;')
for (schema, table), count in sorted(counts.items()):
    print(f'''SELECT '{schema}.{table}|' || count(*) || '|{count}' FROM ONLY "{schema}"."{table}";''')
print('ROLLBACK;')
PY
dx pg_restore --data-only --file=- <"$work/source.dump" 2>"$work/copy.log" |
    python3 "$work/count.py" >"$work/count.sql" 2>"$work/count-prepare.log"
dx psql -XqAt -h /tmp -U supabase_admin -d postgres -v ON_ERROR_STOP=1 \
    <"$work/count.sql" >"$work/count.out" 2>"$work/count.log"
python3 - "$work/count.out" <<'PY'
from pathlib import Path
import re
import sys
lines = Path(sys.argv[1]).read_text().splitlines()
names = set()
for line in lines:
    m = re.fullmatch(r'([a-z0-9_]+\.[a-z0-9_]+)\|(\d+)\|(\d+)', line)
    if not m or m[1] in names or m[2] != m[3]:
        sys.exit('STOP: selected table row-count mismatch')
    names.add(m[1])
if len(names) < 7:
    sys.exit('STOP: too few tables reconciled')
print(f'PASS: exact archived and restored row counts matched for {len(names)} tables')
PY

phase='security and application data checks'
dx psql -XqAt -h /tmp -U supabase_admin -d postgres -v ON_ERROR_STOP=1 >"$work/security.out" 2>"$work/security.log" <<'SQL'
BEGIN READ ONLY;
SELECT (EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='clients')
    AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='workouts')
    AND EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects')
    AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='auth.users'::regclass
                AND tgname='on_auth_user_created' AND tgenabled='O')
    AND NOT EXISTS (SELECT 1 FROM auth.identities i LEFT JOIN auth.users u ON i.user_id=u.id WHERE u.id IS NULL)
    AND NOT EXISTS (SELECT 1 FROM storage.objects o LEFT JOIN storage.buckets b ON o.bucket_id=b.id WHERE b.id IS NULL)
    AND (SELECT count(*)=3 AND bool_and(c.relrowsecurity) FROM pg_class c
         WHERE c.oid IN ('public.clients'::regclass,'public.workouts'::regclass,'storage.objects'::regclass))) AS safe_data;
ROLLBACK;
SQL
[[ $(cat "$work/security.out") == t ]]
echo 'PASS: core RLS policies and registration trigger present; no orphan Auth or Storage references'
echo 'PASS: isolated migration rehearsal; Storage bytes, real app sign-in, email and persistence still require acceptance'
