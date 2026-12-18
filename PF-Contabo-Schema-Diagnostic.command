#!/bin/bash
# PF-Contabo-Schema-Diagnostic.command
#
# Self-contained macOS command: verifies the active Contabo release via the
# signed release operator, locates the database through the existing trusted
# docker-compose backend, and exports a sanitized read-only authorization
# metadata report (RLS policies, private function definitions, public RPC
# signatures, table/column names and triggers) from the production database
# container. No user rows, no credentials, no connection strings and no full
# unfiltered DDL dump.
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

# ---- step 1: verify the active release via the signed operator inventory ------
echo "Step 1: verifying active release via the installed operator..."
RAW_INVENTORY=$($SSH -T "$HOST" "sudo -n /usr/bin/python3 -I -u $OPERATOR inventory" 2>/dev/null) \
  || { echo "HOLD: operator inventory failed (may need passwordless sudo for the operator; falling back to release pointer)"; 
       RAW_INVENTORY=""; }
COMMIT=""
if [[ -n "$RAW_INVENTORY" ]]; then
  B64="$(printf '%s\n' "$RAW_INVENTORY" | sed -n 's/^PF_INVENTORY \([A-Za-z0-9+/=]*\)$/\1/p' | head -1)"
  if [[ -n "$B64" ]]; then
    COMMIT="$(printf '%s' "$B64" | base64 -d 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("commit",""))' 2>/dev/null || true)"
  fi
fi
if [[ -z "$COMMIT" ]]; then
  echo "Operator inventory unavailable; reading the manifest directly..."
  # The live symlink points to releases/<digest>/web; manifest.json is in the
  # parent release directory (STORE/releases/<digest>/manifest.json).
  MANIFEST_JSON=$($SSH -T "$HOST" \
    "cat $STORE/\$(dirname \$(readlink $STORE/live))/manifest.json" 2>/dev/null) \
    || { echo "HOLD: cannot read the release manifest"; exit 1; }
  COMMIT="$(printf '%s' "$MANIFEST_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("commit",""))' 2>/dev/null || true)"
fi
if [[ "$COMMIT" == "$PIN" ]]; then
  echo "PASS: active release matches the verified pin ($PIN)"
else
  echo "HOLD: active release ($COMMIT) does not match the expected pin ($PIN)"
  exit 1
fi

# ---- step 2: write the SQL to a remote temp file (non-interactive, no -tt) ----
# The SQL is never sent through the -tt channel, so it cannot appear as echoed
# commands in the interactive step's output, preventing false success markers.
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

\echo DIAGNOSTIC_COMPLETE
ROLLBACK;
PFSQL
)
$SSH -T "$HOST" "cat > /tmp/pf-schema-diag.sql" <<< "$SQL" \
  || { echo "HOLD: could not upload the SQL file"; exit 1; }

# ---- step 3: execute via the proven docker exec + psql transport (sudo, -tt) ---
# The completion marker DIAGNOSTIC_COMPLETE lives inside the SQL file as a
# \echo directive: it only appears in the output when psql has executed the
# entire file successfully. The echoed shell command line does not contain it.
echo "Step 3: executing read-only diagnostic (enter sudo password if prompted)..."
if $SSH -tt "$HOST" \
  "sudo -v && cd $BACKEND && \
   c=\$(docker compose ps -q db) && \
   [[ \$(printf '%s\n' \"\$c\" | wc -l | tr -d ' ') == '1' ]] && \
   [[ \"\$c\" =~ ^[0-9a-f]{12,64}$ ]] && \
   sudo -n docker exec -i \"\$c\" psql -XqAt -U supabase_admin -d postgres \
     -v ON_ERROR_STOP=1 -f /tmp/pf-schema-diag.sql && \
   rm -f /tmp/pf-schema-diag.sql" \
  2>&1 | tee "$OUT/diagnostic-output.txt"; then
  grep -q "DIAGNOSTIC_COMPLETE" "$OUT/diagnostic-output.txt" \
    && echo "DONE: sanitized authorization metadata in $OUT/diagnostic-output.txt" \
    || { echo "HOLD: diagnostic incomplete (no DIAGNOSTIC_COMPLETE marker in psql output)"; exit 1; }
else
  echo "HOLD: SSH connection or remote execution failed"
  exit 1
fi
