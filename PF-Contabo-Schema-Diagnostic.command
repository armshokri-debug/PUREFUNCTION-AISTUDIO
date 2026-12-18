#!/bin/bash
# PF-Contabo-Schema-Diagnostic.command
#
# Self-contained macOS command: verifies the active Contabo release and exports
# a sanitized, read-only authorization metadata report (RLS policies, private
# function definitions, table/column names, triggers and public RPC signatures)
# from the production database container. No user rows, no credentials, no
# connection strings, and no full unfiltered DDL dump — only the metadata
# needed to write SQL proposals against the real deployed contract.
#
# Usage:
#   bash PF-Contabo-Schema-Diagnostic.command [output-dir]
#
# Requires the existing trusted infrastructure on this Mac only:
#   ~/.ssh/purefunction_contabo_v2      (SSH identity)
#   ~/.ssh/known_hosts                  (pinned Contabo host key)
#   the existing sudo password          (read-only inventory + docker exec)
set -euo pipefail
export LC_ALL=C

PIN="ca83b59dec12e8477d6e161144ec3f45d9330617"
HOST="armin@66.94.122.150"
FINGERPRINT="SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc"
IDENTITY="$HOME/.ssh/purefunction_contabo_v2"
KNOWN="$HOME/.ssh/known_hosts"
OPERATOR="/opt/purefunction/release-chain-v1/contabo-chain-install.py"
BACKEND="/home/armin/pf-backend"
HOSTNAME_EXPECTED="vmi3804544"
STORE="/var/www/pf-release-chain"

OUT="${1:-$HOME/contabo-schema-diagnostic-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"; chmod 700 "$OUT"

# ---- SSH with the pinned identity and host key --------------------------------
[[ -f "$IDENTITY" && -f "$KNOWN" ]] || { echo "HOLD: SSH identity or known_hosts missing"; exit 1; }
WORK="$(mktemp -d /tmp/pf-diag-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
: > "$WORK/known_hosts"
while IFS= read -r line; do
  fp="$(printf '%s\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')"
  [[ "$fp" == "$FINGERPRINT" ]] && printf '%s\n' "$line" >> "$WORK/known_hosts"
done < "$KNOWN"
[[ -s "$WORK/known_hosts" ]] || { echo "HOLD: pinned Contabo host key not found"; exit 1; }
SSH="/usr/bin/ssh -F /dev/null -4 -i $IDENTITY -o BatchMode=yes -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519
  -o UserKnownHostsFile=$WORK/known_hosts -o GlobalKnownHostsFile=/dev/null
  -o UseKeychain=yes -o ClearAllForwardings=yes -o ConnectTimeout=10
  -o ServerAliveInterval=10 -o ServerAliveCountMax=3"

# ---- step 1: verify the active release (non-interactive, no sudo) -------------
echo "Step 1: verifying active release..."
LIVE=$($SSH -T "$HOST" "readlink $STORE/live 2>/dev/null || echo unknown" 2>/dev/null) \
  || { echo "HOLD: cannot reach Contabo host"; exit 1; }
echo "Release pointer: $LIVE"
# The live symlink names a release digest directory; the manifest inside carries
# the commit. Read it directly — no sudo needed for a world-readable release.
COMMIT=$($SSH -T "$HOST" \
  "python3 -c \"import json,os; d='$STORE/'+os.readlink('$STORE/live').strip().split('/')[-1]; m=json.load(open(os.path.join(d,'manifest.json'))); print(m.get('commit',''))\"" 2>/dev/null) \
  || COMMIT=""
if [[ "$COMMIT" == "$PIN" ]]; then
  echo "PASS: active release matches the verified pin"
else
  echo "HOLD: active release ($COMMIT) does not match the expected pin ($PIN)"
  echo "       (the release pointer may reference a different digest; verify manually)"
  exit 1
fi

# ---- step 2: read-only database metadata export (interactive for sudo) -------
# SQL is base64-encoded locally and decoded on the remote to eliminate all
# nested quoting issues. NULL policy predicates are coalesced to empty strings.
SQL=$(cat <<'PFSQL'
BEGIN READ ONLY; SET LOCAL statement_timeout = '30s';

\echo === RLS POLICIES ===
SELECT tablename || E'\t' || policyname || E'\t' || cmd || E'\t'
  || coalesce(qual,'') || E'\t' || coalesce(with_check,'')
  FROM pg_policies WHERE schemaname = 'public'
  ORDER BY tablename, policyname;

\echo === AUTH FUNCTION DEFINITIONS ===
SELECT pg_get_functiondef(p.oid) || ';'
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
  ORDER BY p.proname;

\echo === PUBLIC RPC SIGNATURES ===
SELECT p.proname || '(' || pg_get_function_arguments(p.oid) || ')'
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND (p.proname LIKE 'pf\_%' OR p.proname LIKE 'save\_%' OR p.proname LIKE '%\_secure%')
  ORDER BY p.proname;

\echo === TABLE COLUMNS ===
SELECT table_name || E'\t' || column_name || E'\t' || data_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
  ORDER BY table_name, ordinal_position;

\echo === TRIGGERS ===
SELECT event_object_table || E'\t' || trigger_name || E'\t' || action_timing || E'\t' || event_manipulation
  FROM information_schema.triggers
  WHERE trigger_schema = 'public'
  ORDER BY event_object_table, trigger_name;

ROLLBACK;
PFSQL
)
SQL_B64="$(printf '%s' "$SQL" | base64)"

REMOTE_SCRIPT=$(cat <<PFREMOTE
set -eu
[[ "\$(hostname -s)" == "$HOSTNAME_EXPECTED" ]] || { echo "HOLD: unexpected host"; exit 1; }
[[ -f "$OPERATOR" ]] || echo "WARN: operator script not found, using release pointer directly"
sudo -v
cd "$BACKEND"
container="\$(docker compose ps -q db)"
[[ "\$(printf '%s\n' "\$container" | wc -l | tr -d ' ')' == "1" ]] || { echo "HOLD: database container not uniquely identified"; exit 1; }
[[ "\$container" =~ ^[0-9a-f]{12,64}\$ ]] || { echo "HOLD: invalid container identity"; exit 1; }
echo "DB_CONTAINER=\$container"
printf '%s' "$SQL_B64" | base64 -d | sudo -n docker exec -i "\$container" \
  psql -XqAt -U supabase_admin -d postgres -v ON_ERROR_STOP=1
echo "DIAGNOSTIC_COMPLETE"
PFREMOTE
)

echo "Step 2: exporting sanitized authorization metadata (enter sudo password if prompted)..."
if $SSH -tt "$HOST" bash -s <<< "$REMOTE_SCRIPT" 2>&1 | tee "$OUT/diagnostic-output.txt"; then
  grep -q "DIAGNOSTIC_COMPLETE" "$OUT/diagnostic-output.txt" \
    && echo "DONE: sanitized authorization metadata in $OUT/diagnostic-output.txt" \
    || { echo "HOLD: diagnostic incomplete"; exit 1; }
else
  echo "HOLD: SSH connection or remote execution failed"
  exit 1
fi
