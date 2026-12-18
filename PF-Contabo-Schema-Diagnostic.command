#!/bin/bash
# PF-Contabo-Schema-Diagnostic.command
#
# Self-contained macOS command: verifies the active Contabo release and exports
# a sanitized, read-only authorization schema report (policies, function
# definitions, table/column names and schema DDL) from the production database
# container. Absolutely no user rows, no credentials and no connection strings
# are printed or saved.
#
# Usage:
#   bash PF-Contabo-Schema-Diagnostic.command [--pin <full-40-char-SHA>] [output-dir]
#
# Requires the existing trusted infrastructure on this Mac only:
#   ~/.ssh/purefunction_contabo_v2      (SSH identity)
#   ~/.ssh/known_hosts                  (pinned Contabo host key)
#   sudo password (the existing one)    (read-only inventory + docker exec)
set -euo pipefail
export LC_ALL=C

PIN_SHORT="ca83b59"
HOST="armin@66.94.122.150"
FINGERPRINT="SHA256:YpHXCzGnmLnlKdaVR/X2Qoyz7ddPpPUqtzLWCrIeaAc"
IDENTITY="$HOME/.ssh/purefunction_contabo_v2"
KNOWN="$HOME/.ssh/known_hosts"
OPERATOR="/opt/purefunction/release-chain-v1/contabo-chain-install.py"
BACKEND="/home/armin/pf-backend"
HOSTNAME_EXPECTED="vmi3804544"

# ---- arguments ---------------------------------------------------------------
PIN=""
OUT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --pin) PIN="$2"; shift 2;;
    --pin=*) PIN="${1#--pin=}"; shift;;
    *) if [[ -z "$OUT" ]]; then OUT="$1"; shift; else echo "HOLD: unexpected argument $1"; exit 1; fi;;
  esac
done

# ---- resolve the pin to a full 40-character SHA ------------------------------
if [[ -z "$PIN" ]]; then
  REPO="$(cd "$(dirname "$0")" 2>/dev/null && git rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -n "$REPO" ]]; then
    PIN="$(git -C "$REPO" rev-parse --verify "${PIN_SHORT}^{commit}" 2>/dev/null || true)"
  fi
  if [[ -z "$PIN" ]]; then
    for candidate in "$HOME/purefunction" "$HOME/PUREFUNCTION-AISTUDIO" "$REPO"; do
      [[ -n "$PIN" ]] && break
      [[ -n "$candidate" && -d "$candidate/.git" ]] && \
        PIN="$(git -C "$candidate" rev-parse --verify "${PIN_SHORT}^{commit}" 2>/dev/null || true)"
    done
  fi
fi
[[ "$PIN" =~ ^[0-9a-f]{40}$ ]] || { echo "HOLD: pass --pin <full-40-char-SHA> (could not resolve ${PIN_SHORT} locally)"; exit 1; }
echo "Verifying active release: $PIN"

# ---- SSH with the pinned identity and host key -------------------------------
[[ -f "$IDENTITY" && -f "$KNOWN" ]] || { echo "HOLD: SSH identity or known_hosts missing"; exit 1; }
WORK="$(mktemp -d /tmp/pf-diag-XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
: > "$WORK/known_hosts"
while IFS= read -r line; do
  fingerprint="$(printf '%s\n' "$line" | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')"
  [[ "$fingerprint" == "$FINGERPRINT" ]] && printf '%s\n' "$line" >> "$WORK/known_hosts"
done < "$KNOWN"
[[ -s "$WORK/known_hosts" ]] || { echo "HOLD: pinned Contabo host key not found"; exit 1; }
SSH=(/usr/bin/ssh -F /dev/null -4 -i "$IDENTITY" -o BatchMode=yes -o IdentitiesOnly=yes
     -o StrictHostKeyChecking=yes -o HostKeyAlgorithms=ssh-ed25519
     -o UserKnownHostsFile="$WORK/known_hosts" -o GlobalKnownHostsFile=/dev/null
     -o UseKeychain=yes -o ClearAllForwardings=yes -o ConnectTimeout=10
     -o ServerAliveInterval=10 -o ServerAliveCountMax=3)

# ---- remote read-only inventory and schema export -----------------------------
REMOTE='
set -eu
[[ -f /opt/purefunction/release-chain-v1/contabo-chain-install.py ]] || { echo "HOLD: operator missing"; exit 1; }
sudo -v
inventory="$(sudo -n /usr/bin/python3 -I -u '"$OPERATOR"' inventory 2>/dev/null)" || { echo "HOLD: inventory failed"; exit 1; }
commit="$(printf "%s\n" "$inventory" | sed -n "s/^PF_INVENTORY \([A-Za-z0-9+/=]*\)$/\\1/p" | head -1)"
[[ -n "$commit" ]] && commit="$(printf "%s" "$commit" | base64 -d 2>/dev/null | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"commit\",\"\"))" 2>/dev/null)" || commit=""
echo "ACTIVE_RELEASE=$commit"
[[ "$commit" == "'"$PIN"'" ]] || { echo "HOLD: active release does not match the verified pin"; exit 1; }
[[ "$(hostname -s)" == "'"$HOSTNAME_EXPECTED"'" ]] || { echo "HOLD: unexpected host"; exit 1; }
cd '"$BACKEND"'
container="$(docker compose ps -q db)"
[[ "$(printf "%s\n" "$container" | wc -l | tr -d " ")" == "1" ]] || { echo "HOLD: database container not uniquely identified"; exit 1; }
[[ "$container" =~ ^[0-9a-f]{12,64}$ ]] || { echo "HOLD: invalid container identity"; exit 1; }
psql="docker exec -i $container psql -XqAt -U supabase_admin -d postgres -v ON_ERROR_STOP=1"
echo "=== SCHEMA DDL (public+private, no rows, no ACLs, no owners) ==="
docker exec "$container" pg_dump -U supabase_admin --schema-only --no-owner --no-privileges \
  --schema=public --schema=private
echo "=== END SCHEMA DDL ==="
echo "=== RLS POLICIES ==="
"$psql" <<'"'"'PFSQL'"'"'
BEGIN READ ONLY; SET LOCAL statement_timeout = '"'"'30s'"'"';
SELECT tablename || E"\t" || policyname || E"\t" || cmd || E"\t" || qual || E"\t" || with_check
  FROM pg_policies WHERE schemaname = '"'"'public'"'"' ORDER BY tablename, policyname;
ROLLBACK;
PFSQL
echo "=== END RLS POLICIES ==="
echo "=== AUTH FUNCTION DEFINITIONS ==="
"$psql" <<'"'"'PFSQL'"'"'
BEGIN READ ONLY; SET LOCAL statement_timeout = '"'"'30s'"'"';
SELECT pg_get_functiondef(p.oid) || E";\n"
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = '"'"'private'"'"' ORDER BY p.proname;
ROLLBACK;
PFSQL
echo "=== END AUTH FUNCTION DEFINITIONS ==="
echo "=== TABLE COLUMNS ==="
"$psql" <<'"'"'PFSQL'"'"'
BEGIN READ ONLY; SET LOCAL statement_timeout = '"'"'30s'"'"';
SELECT table_name || E"\t" || column_name || E"\t" || data_type
  FROM information_schema.columns WHERE table_schema = '"'"'public'"'"'
  ORDER BY table_name, ordinal_position;
ROLLBACK;
PFSQL
echo "=== END TABLE COLUMNS ==="
echo "=== PUBLIC RPC SIGNATURES ==="
"$psql" <<'"'"'PFSQL'"'"'
BEGIN READ ONLY; SET LOCAL statement_timeout = '"'"'30s'"'"';
SELECT p.proname || "(" || pg_get_function_arguments(p.oid) || ")"
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = '"'"'public'"'"' AND (p.proname LIKE '"'"'pf_%'"'"' OR p.proname LIKE '"'"'save_%'"'"')
  ORDER BY p.proname;
ROLLBACK;
PFSQL
echo "=== END PUBLIC RPC SIGNATURES ==="
echo "DIAGNOSTIC_COMPLETE"
'
OUT="${OUT:-$HOME/contabo-schema-diagnostic-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
chmod 700 "$OUT"
if "${SSH[@]}" "$HOST" bash -s <<< "$REMOTE" | tee "$OUT/diagnostic-output.txt"; then
  grep -q "DIAGNOSTIC_COMPLETE" "$OUT/diagnostic-output.txt" \
    && echo "DONE: sanitized schema report in $OUT/diagnostic-output.txt" \
    || { echo "HOLD: diagnostic incomplete"; exit 1; }
else
  echo "HOLD: SSH connection or remote execution failed"
  exit 1
fi
