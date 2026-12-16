#!/bin/bash
# PF-Contabo-Program-Release.command  ·  Pure Function
#
# Standalone macOS launcher. Runs from Downloads with no repository checkout:
# it fetches the pinned candidate from GitHub into a private scratch directory,
# verifies commit and tree, builds twice, and drives the installed V3 signed
# release chain (scripts/release/, unchanged) through the recorded host policy.
#
# CANDIDATE  full reviewed commit for this release (set below)
# PARENT     the active release, verified through the host chain before any build
#
#   bash PF-Contabo-Program-Release.command                 prepare → ACTIVATE → verify
#   bash PF-Contabo-Program-Release.command --prepare-only  default: stop at the signed seal
#   bash PF-Contabo-Program-Release.command --config-only   show the verified backend only
#   bash PF-Contabo-Program-Release.command --self-test     offline logic checks
#   bash PF-Contabo-Program-Release.command rollback        roll back the live release
#
# Two stages, authorized separately:
#   Stage 1  SQL   applied by the approved operator with psql, after the backup
#                  receipt (docs/P0_PROGRAM_PERSISTENCE.md). This launcher never
#                  writes to a database.
#   Stage 2  Frontend, through the signed chain: reproducible double build, unit
#                  suite, dist contract, encrypted-backup verification and the
#                  isolated restore rehearsal inside the chain's own prepare.
# No mismatch proceeds, and nothing is activated without the chain's typed
# ACTIVATE prompt and a separate owner decision.
set -euo pipefail

CANDIDATE=feat/phase0-reliability
PREDECESSOR=3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34
PREDECESSOR_SHORT=${PREDECESSOR:0:7}
ORIGIN=https://app.pure-function.com
REPO_URL=https://github.com/armshokri-debug/PUREFUNCTION-AISTUDIO.git
STATE="$HOME/.pure-function-release"
LOG="$STATE/releases.log"
KEY="$STATE/owner-ed25519.pem"
SSH_KEY="$HOME/.ssh/purefunction_contabo_v2"
SSH_KNOWN="$HOME/.ssh/known_hosts"
ENV_FILE="$STATE/frontend.env"

pass() { printf 'PASS  %s\n' "$*"; }
note() { printf 'NOTE  %s\n' "$*"; }
hold() { printf 'HOLD  %s\n' "$*" >&2; exit 1; }
section() { printf '\n== %s\n' "$*"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fail_with() { tail -n 40 "$1" 2>/dev/null || true; hold "$2"; }

# ---------------------------------------------------------------------------
# Pure helpers. They are exercised by --self-test, so the receipt, rollback and
# interrupted-state logic is checked without a network, a key or a host.
# ---------------------------------------------------------------------------

# The chain rolls back FROM the release that is live now, so the pair is the
# currently activated release's manifest digest and its seal digest.
rollback_line() { # <runner> <release-id> <seal>
  printf '%s rollback %s %s\n' "$1" "$2" "$3"
}

# <log file> → newest recorded "id seal commit" triple, empty when none.
# Avoids awk interval expressions: macOS awk does not support them.
last_release() {
  [ -f "$1" ] || return 0
  awk 'NF==4 && length($2)==64 && $2 !~ /[^a-f0-9]/ && length($3)==64 && $3 !~ /[^a-f0-9]/ {
         id=$2; seal=$3; commit=$4 }
       END { if (id != "") printf "%s %s %s\n", id, seal, commit }' "$1"
}

# <runner output> → release id and seal reported by PF_PREPARED.
parse_prepared() {
  awk '$1=="PF_PREPARED" && length($2)==64 && $2 !~ /[^a-f0-9]/ && length($3)==64 && $3 !~ /[^a-f0-9]/ {
         id=$2; seal=$3 }
       END { if (id != "") printf "%s %s\n", id, seal }' "$1"
}

# Maps the chain's own refusal codes to what the owner must do next.
hold_guidance() {
  case "$1" in
    *COMMIT_ALREADY_ACTIVE*)
      echo "This commit is already the live release; nothing to do." ;;
    *EXISTING_JOURNAL_NO_REPLAY*)
      echo "An activation journal already exists for this release. Do not retry: the host health timer recovers pending journals within about five minutes. Re-run this launcher afterwards." ;;
    *OTHER_RELEASE_RECOVERY_REQUIRED*)
      echo "Another release has a pending journal. Let the host recover it (health timer, or the monitor operation) before preparing this one." ;;
    *PREDECESSOR_OR_BOOTSTRAP*|*ACTIVE_CHAIN_POINTER*)
      echo "The live pointer changed while this packet was built. Re-run this launcher so the packet binds the current release." ;;
    *BACKUP_FRESHNESS_CHECK_FAILED*|*BACKUP_EVIDENCE_CHANGED*)
      echo "Backup evidence failed. Take a fresh encrypted backup and re-run; do not activate on an unverified backup." ;;
    *SEALED_POLICY_CHANGED*|*POLICY_EVIDENCE*|*HOST_POLICY_CHECK_FAILED*)
      echo "The host policy refused the release. Keep the live release and ask the operator to review the host installation." ;;
    *SIGNED_POINTER_DRIFT*|*LIVE_POINTER_DRIFT*|*LIVE_RELEASE_DRIFT*)
      echo "The live pointer moved during the transaction. Inspect the host journal before any further attempt." ;;
    *) echo "The chain refused. Keep the live release; read the HOLD line above before retrying." ;;
  esac
}

# <endpoint> → 0 when it is an acceptable API base.
valid_endpoint() {
  python3 - "$1" <<'PY'
import sys, urllib.parse
url = sys.argv[1]
if not url.startswith('https://'):
    sys.exit(1)
try:
    parts = urllib.parse.urlsplit(url)
except ValueError:
    sys.exit(1)
ok = (parts.scheme == 'https' and bool(parts.hostname) and not parts.username
      and not parts.password and not parts.query and not parts.fragment
      and (parts.path in ('', '/') or parts.path.rstrip('/').count('/') <= 1))
sys.exit(0 if ok else 1)
PY
}

# <status> <body> → 0 when a PostgREST zero-row probe answered as recorded.
# This is the probe the release evidence already uses: an empty selection with
# the publishable key must return 200 and an empty JSON array. No OpenAPI root
# is involved, so a deployment that disables it is still recognised.
zero_row_ok() {
  [ "$1" = "200" ] || return 1
  printf '%s' "$2" | python3 -c 'import json,sys
data = json.load(sys.stdin)
sys.exit(0 if isinstance(data, list) and not data else 1)' 2>/dev/null
}

# <base> <key> → 0 when the recorded zero-row probe answers on this base.
# profiles is the core table; clients is the fallback for older schemas.
probe_zero_row() {
  local base=$1 key=$2 table status body
  for table in profiles clients; do
    body="$WORKDIR/probe-$table.json"
    status=$(curl -q --silent --show-error --max-time 20 -o "$body" -w '%{http_code}' \
      -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Accept: application/json' \
      "$base/rest/v1/$table?select=id&limit=0") || continue
    zero_row_ok "$status" "$(cat "$body")" && return 0
  done
  return 1
}

# <base> <key> → 0 when the Auth service answers with the publishable key.
probe_auth() {
  local base=$1 key=$2 api status body
  for api in settings health; do
    body="$WORKDIR/auth-$api.json"
    status=$(curl -q --silent --show-error --max-time 20 -o "$body" -w '%{http_code}' \
      -H "apikey: $key" -H 'Accept: application/json' "$base/auth/v1/$api") || continue
    if [ "$status" = "200" ] && python3 -c 'import json,sys
data = json.load(open(sys.argv[1]))
sys.exit(0 if isinstance(data, dict) and data else 1)' "$body" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# <commit reported by the host for the live release> → 0 only for the pin,
# this hotfix, or (defensively) the same release again.
predecessor_ok() {
  case "$1" in
    "$PREDECESSOR"|"$PREDECESSOR_SHORT"|"$PIN"|"$STAMP") return 0 ;;
    *) return 1 ;;
  esac
}

# <bundle text> → candidate bases found in the compiled application.
bundle_candidates() {
  python3 - "$1" <<'PY'
import re, sys
text = sys.stdin.read() if len(sys.argv) < 2 or sys.argv[1] == '-' else open(sys.argv[1], 'r', errors='replace').read()
found = []
for match in re.finditer(r'https://[A-Za-z0-9.-]+(?::[0-9]{2,5})?(?:/[A-Za-z0-9._~%-]{1,40})?', text):
    url = match.group(0).rstrip('/')
    if url not in found:
        found.append(url)
for url in found[:24]:
    print(url)
PY
}

self_test() {
  local failures=0
  hex() { printf "$1%.0s" {1..64}; }
  check() { if [ "$2" = "$3" ]; then printf 'PASS  %s\n' "$1"; else printf 'FAIL  %s\n      got: %s\n' "$1" "$2" >&2; failures=$((failures + 1)); fi; }
  has() { case "$1" in *"$2"*) return 0;; *) return 1;; esac; }
  check_true() {
    local label=$1
    shift
    if "$@"; then printf 'PASS  %s\n' "$label"
    else printf 'FAIL  %s\n' "$label" >&2; failures=$((failures + 1)); fi
  }

  local fixture="$WORKDIR/selftest.log"
  local newer=1111111111111111111111111111111111111111111111111111111111111111
  printf '%s %s %s %s\n' '2026-12-15T10:00:00Z' "$(hex a)" "$(hex b)" "$PREDECESSOR_SHORT" > "$fixture"
  printf '%s %s %s %s\n' '2026-12-16T10:00:00Z' "$(hex c)" "$(hex d)" "$newer" >> "$fixture"

  check "rollback targets the release that is live now" \
    "$(rollback_line runner "$(hex c)" "$(hex d)")" \
    "runner rollback $(hex c) $(hex d)"
  check "receipt exposes the newest release only" \
    "$(last_release "$fixture")" "$(hex c) $(hex d) $newer"
  check "an empty receipt has no rollback target" "$(last_release "$WORKDIR/missing.log")" ""
  printf 'malformed line\n%s short seal\n' "$(hex e)" > "$WORKDIR/bad.log"
  check "a malformed receipt is ignored" "$(last_release "$WORKDIR/bad.log")" ""

  check "the pinned production predecessor is accepted" \
    "$(predecessor_ok "$PREDECESSOR" && printf ok)" "ok"
  check "the short predecessor form is accepted" \
    "$(predecessor_ok "$PREDECESSOR_SHORT" && printf ok)" "ok"
  if predecessor_ok "1caac7b"; then printf 'FAIL  an unexpected live release must be refused\n' >&2; failures=$((failures + 1)); else pass "unexpected live release refused"; fi
  if predecessor_ok ""; then printf 'FAIL  an empty live commit must be refused\n' >&2; failures=$((failures + 1)); else pass "empty live commit refused"; fi

  check_true "a zero-row probe answers" zero_row_ok 200 '[]'
  if zero_row_ok 200 '[{"id":"row"}]'; then printf 'FAIL  a returned row must not count as zero rows\n' >&2; failures=$((failures + 1)); else pass "returned rows are rejected"; fi
  if zero_row_ok 401 '[]'; then printf 'FAIL  an unauthorized probe must be rejected\n' >&2; failures=$((failures + 1)); else pass "unauthorized probe rejected"; fi
  if zero_row_ok 200 'not-json'; then printf 'FAIL  a non-JSON probe must be rejected\n' >&2; failures=$((failures + 1)); else pass "non-JSON probe rejected"; fi

  printf 'PF_PREPARED %s %s\n' "$(hex e)" "$(hex f)" > "$WORKDIR/prepared.out"
  check "prepare-only parses the reported seal" \
    "$(parse_prepared "$WORKDIR/prepared.out")" "$(hex e) $(hex f)"
  printf 'noise\n' > "$WORKDIR/prepared.bad"
  check "an unreported preparation is refused" "$(parse_prepared "$WORKDIR/prepared.bad")" ""

  check_true "interrupted activation is never retried blindly" \
    has "$(hold_guidance 'HOLD: EXISTING_JOURNAL_NO_REPLAY')" "Do not retry"
  check_true "another release's journal is reported" \
    has "$(hold_guidance 'HOLD: OTHER_RELEASE_RECOVERY_REQUIRED')" "pending journal"
  check_true "an already-active commit is a no-op" \
    has "$(hold_guidance 'HOLD: COMMIT_ALREADY_ACTIVE')" "already the live release"
  check_true "a moved pointer asks for a rebuild" \
    has "$(hold_guidance 'HOLD: PREDECESSOR_OR_BOOTSTRAP')" "Re-run this launcher"
  check_true "a refused backup blocks activation" \
    has "$(hold_guidance 'HOLD: BACKUP_FRESHNESS_CHECK_FAILED')" "fresh encrypted backup"

  check_true "self-hosted API base accepted" valid_endpoint "https://api.pure-function.com"
  check_true "self-hosted path base accepted" valid_endpoint "https://app.pure-function.com/supabase"
  if valid_endpoint "http://api.pure-function.com"; then printf 'FAIL  plain http must be refused\n' >&2; failures=$((failures + 1)); else pass "plain http refused"; fi
  if valid_endpoint "https://user:pw@api.example.com"; then printf 'FAIL  credentialed URL must be refused\n' >&2; failures=$((failures + 1)); else pass "credentialed URL refused"; fi
  if valid_endpoint "https://api.example.com/?x=1"; then printf 'FAIL  query string must be refused\n' >&2; failures=$((failures + 1)); else pass "query string refused"; fi

  printf '%s\n' 'const x="https://api.pure-function.com";const y="https://app.pure-function.com/supabase/"' > "$WORKDIR/bundle.js"
  check "bundle extraction keeps self-hosted bases" \
    "$(bundle_candidates "$WORKDIR/bundle.js" | tr '\n' ' ')" \
    "https://api.pure-function.com https://app.pure-function.com/supabase "

  [ "$failures" -eq 0 ] || hold "$failures launcher self-test case(s) failed."
  pass "Launcher self-test: receipt, pin, probes, prepare and rollback logic"
}

# ---------------------------------------------------------------------------
# 0. Platform, arguments and the installed signing infrastructure
# ---------------------------------------------------------------------------
case "${1:-}" in
  rollback|--prepare-only|--config-only|--self-test|"") ;;
  *) printf 'Usage: %s [--prepare-only|--config-only|--self-test|rollback]\n' "$0" >&2; exit 2 ;;
esac

WORKDIR=$(mktemp -d "${TMPDIR:-/tmp}/pf-p0.XXXXXX")
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

if [ "${1:-}" = "--self-test" ]; then
  section "Launcher self-test"
  command -v python3 >/dev/null || hold "python3 is required to run the self-test."
  self_test
  exit 0
fi

section "Platform and tools"
[ "$(uname -s)" = "Darwin" ] || hold "This launcher runs on macOS."
for tool in git node npm npx python3 curl shasum openssl ssh ssh-keygen rsync awk; do
  command -v "$tool" >/dev/null || hold "Missing required tool: $tool"
done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || hold "Node 22 or later is required (found $(node -v))."
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' \
  || hold "Python 3.11 or later is required."
pass "macOS, Node $(node -v), Python $(python3 -V 2>&1 | awk '{print $2}')"

section "Installed signing infrastructure"
[ -f "$KEY" ] || hold "Missing enrolled signing key at $KEY (run the setup command first)."
[ "$(stat -f '%Lp' "$KEY")" = "600" ] || hold "The signing key must be mode 0600."
grep -q -- 'BEGIN ENCRYPTED PRIVATE KEY' "$KEY" || grep -q -- 'BEGIN PRIVATE KEY' "$KEY" \
  || hold "The signing key is not a PEM private key."
[ -f "$SSH_KEY" ] || hold "Missing Contabo SSH identity at $SSH_KEY."
[ -f "$SSH_KNOWN" ] || hold "Missing pinned known_hosts at $SSH_KNOWN."
ssh-keygen -F 66.94.122.150 -f "$SSH_KNOWN" >/dev/null 2>&1 \
  || hold "The pinned Contabo host key is not in $SSH_KNOWN."
pass "Owner key and pinned Contabo host key present"

# ---------------------------------------------------------------------------
# 1. Candidate source tree: an explicit full 40-character commit, verified.
#    A branch name or a short SHA is refused: the signed manifest must name an
#    immutable commit that cannot move under the release.
# ---------------------------------------------------------------------------
section "Candidate source tree"
is_full_sha() { case "$1" in *[!0-9a-f]*) return 1 ;; esac; [ ${#1} -eq 40 ]; }
if [ -z "${CANDIDATE:-}" ]; then
  note "No candidate given; using this checkout's HEAD as the candidate."
elif ! is_full_sha "$CANDIDATE"; then
  hold "The candidate must be a full 40-character commit SHA (got '$CANDIDATE'). A branch or short SHA would not be immutable."
fi
SRC=""
if git rev-parse --git-dir >/dev/null 2>&1; then
  # A local checkout is used only when the candidate commit is present in it.
  if [ -n "${CANDIDATE:-}" ] && git cat-file -e "$CANDIDATE^{commit}" 2>/dev/null; then
    SRC=$(pwd -P)
    note "Using the local checkout at $SRC"
  elif [ -z "${CANDIDATE:-}" ] && git rev-parse --verify HEAD >/dev/null 2>&1; then
    CANDIDATE=$(git rev-parse HEAD)
    SRC=$(pwd -P)
    note "Using the local checkout at $SRC"
  fi
fi
if [ -z "$SRC" ]; then
  is_full_sha "${CANDIDATE:-}" || hold "A full 40-character candidate SHA is required when this is not a checkout containing it."
  note "Fetching $CANDIDATE from GitHub."
  git init --quiet "$WORKDIR/repo"
  git -C "$WORKDIR/repo" remote add origin "$REPO_URL"
  if ! git -C "$WORKDIR/repo" fetch --quiet --depth 1 origin "$CANDIDATE" 2>/dev/null; then
    git -C "$WORKDIR/repo" fetch --quiet --depth 1 origin '+refs/heads/*:refs/remotes/origin/*' \
      || hold "Cannot reach GitHub to fetch the candidate."
  fi
  git -C "$WORKDIR/repo" cat-file -e "$CANDIDATE^{commit}" 2>/dev/null \
    || hold "Commit $CANDIDATE is not reachable from the remote branches."
  git -C "$WORKDIR/repo" checkout --quiet --detach "$CANDIDATE" 2>/dev/null \
    || git -C "$WORKDIR/repo" fetch --quiet --depth 1 origin "$CANDIDATE" \
    || hold "Cannot check out the candidate commit."
  SRC="$WORKDIR/repo"
fi
is_full_sha "$CANDIDATE" || hold "Resolved candidate is not a full 40-character SHA."
[ "$(git -C "$SRC" rev-parse HEAD)" = "$CANDIDATE" ] || hold "The source tree is not at the candidate commit."
[ -z "$(git -C "$SRC" status --porcelain)" ] || hold "The source tree is not clean."
TREE=$(git -C "$SRC" rev-parse 'HEAD^{tree}')
STAMP=${CANDIDATE:0:7}
pass "Checkout $CANDIDATE (tree $TREE, stamp $STAMP)"
cd "$SRC"

# ---------------------------------------------------------------------------
# 2. Backend configuration: self-hosted, discovered and verified.
# ---------------------------------------------------------------------------
section "Production backend configuration"
resolve_backend() {
  # An owner-maintained file always wins; it is validated before use.
  if [ -f "$ENV_FILE" ]; then
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    if [ -n "${VITE_SUPABASE_URL:-}" ] && [ -n "${VITE_SUPABASE_ANON_KEY:-}" ]; then
      valid_endpoint "$VITE_SUPABASE_URL" || return 1
      return 0
    fi
  fi
  # Otherwise read the live bundle for the anon key and every candidate base,
  # then verify the pair with the recorded probes (no OpenAPI root).
  python3 - "$ORIGIN" "$WORKDIR" <<'PY' || return 1
import base64, json, os, re, sys, urllib.request
origin, out = sys.argv[1], sys.argv[2]
def get(path):
    with urllib.request.urlopen(origin + path, timeout=25) as response:
        return response.read()
html = get('/').decode('utf8', 'replace')
entry = re.findall(r'<script[^>]*\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"', html)
if len(entry) != 1:
    sys.exit(1)
js = get(entry[0]).decode('utf8', 'replace')
keys = set()
for match in re.finditer(r'eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}', js):
    token = match.group(0)
    try:
        payload = token.split('.')[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
    except Exception:
        continue
    if claims.get('role') == 'anon':
        keys.add(token)
if len(keys) != 1:
    sys.exit(1)
bases = []
for match in re.finditer(r'https://[A-Za-z0-9.-]+(?::[0-9]{2,5})?(?:/[A-Za-z0-9._~%-]{1,40})?', js):
    base = match.group(0).rstrip('/')
    if base not in bases:
        bases.append(base)
# The client is constructed as createClient(url, key), so the trusted endpoint
# sits next to the anon key literal in the compiled module. Only that adjacency
# is offered; without it the full candidate list is offered and the bash probe
# still requires exactly one verified base.
key = keys.pop()
positions = [found.start() for found in re.finditer(re.escape(key), js)]
near = [base for match in re.finditer(r'https://[A-Za-z0-9.-]+(?::[0-9]{2,5})?(?:/[A-Za-z0-9._~%-]{1,40})?', js)
        if positions and min(abs(match.start() - position) for position in positions) <= 200
        for base in [match.group(0).rstrip('/')]]
ordered = list(dict.fromkeys(near)) if near else bases
os.makedirs(out, exist_ok=True)
with open(os.path.join(out, 'anon-key'), 'w') as handle:
    handle.write(key)
with open(os.path.join(out, 'candidates'), 'w') as handle:
    handle.write('\n'.join(ordered[:24]) + '\n')
PY
  local base key verified="" count=0
  key=$(cat "$WORKDIR/anon-key")
  while read -r base; do
    [ -n "$base" ] || continue
    valid_endpoint "$base" || continue
    probe_zero_row "$base" "$key" || continue
    probe_auth "$base" "$key" || continue
    count=$((count + 1))
    verified=$base
  done < "$WORKDIR/candidates"
  # Exactly one trusted endpoint may answer; two is ambiguity and fails closed.
  if [ "$count" -ne 1 ]; then
    return 1
  fi
  mkdir -p "$(dirname "$ENV_FILE")"
  printf 'VITE_SUPABASE_URL=%s\nVITE_SUPABASE_ANON_KEY=%s\n' "$verified" "$key" > "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  return 0
}
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
if [ -n "${VITE_SUPABASE_URL:-}" ] && [ -n "${VITE_SUPABASE_ANON_KEY:-}" ]; then
  # A stored endpoint is re-verified every run: it must still be the trusted
  # production API, and a mismatch fails closed rather than building against it.
  valid_endpoint "$VITE_SUPABASE_URL" || hold "The stored VITE_SUPABASE_URL is not an https base URL."
  probe_zero_row "$VITE_SUPABASE_URL" "$VITE_SUPABASE_ANON_KEY" \
    || hold "The stored backend did not answer the zero-row probe; refusing to build against an unverified endpoint."
  probe_auth "$VITE_SUPABASE_URL" "$VITE_SUPABASE_ANON_KEY" \
    || hold "The stored backend did not answer the Auth probe; refusing to build against an unverified endpoint."
  pass "Backend $VITE_SUPABASE_URL re-verified from $ENV_FILE"
else
  if ! resolve_backend >/dev/null; then
    hold "Could not verify exactly one trusted Supabase endpoint in the live bundle. Create $ENV_FILE with VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY."
  fi
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  valid_endpoint "$VITE_SUPABASE_URL" || hold "The discovered backend is not an https base URL."
  pass "Backend $VITE_SUPABASE_URL verified with the zero-row and Auth probes"
fi
[ -n "${VITE_SUPABASE_ANON_KEY:-}" ] || hold "VITE_SUPABASE_ANON_KEY is empty."
python3 - "$VITE_SUPABASE_ANON_KEY" <<'PY' || hold "VITE_SUPABASE_ANON_KEY is not an anon-role JWT."
import base64, json, sys
token = sys.argv[1]
try:
    payload = token.split('.')[1]
    claims = json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4)))
except Exception:
    sys.exit(1)
sys.exit(0 if claims.get('role') == 'anon' else 1)
PY
unset VITE_ERROR_ENDPOINT || true
export VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY
# The build stamp must be the exact candidate commit, so the compiled bundle and
# the signed manifest name the same source.
export GITHUB_SHA="$CANDIDATE"
pass "Anon key fingerprint $(printf '%s' "$VITE_SUPABASE_ANON_KEY" | shasum -a 256 | cut -c1-12)"

if [ "${1:-}" = "--config-only" ]; then
  printf '\nBackend %s\nKey fingerprint %s\nStored in %s\n' \
    "$VITE_SUPABASE_URL" "$(printf '%s' "$VITE_SUPABASE_ANON_KEY" | shasum -a 256 | cut -c1-12)" "$ENV_FILE"
  exit 0
fi

# ---------------------------------------------------------------------------
# 2b. Signed production predecessor, verified through the installed host chain
#    One read-only SSH call to the existing operator. release-chain.load()
#    verifies the live release's signed manifest and monitor() re-verifies its
#    bytes and the database contract, so the reported commit is the verified
#    live release. The live pointer must name that same release. Any mismatch,
#    unreachable host or unreadable pointer fails closed before any build.
# ---------------------------------------------------------------------------
section "Signed production predecessor (host chain)"
HOST=armin@66.94.122.150
STORE=/var/www/pf-release-chain
INVENTORY="sudo /usr/bin/python3 -I -u /opt/purefunction/release-chain-v1/contabo-chain-install.py inventory"
# Interactive: the host requires sudo for the chain operator, so its password
# prompt must reach this terminal. A forced pty (and no BatchMode) keeps that
# prompt visible and answerable; only host-key checking stays strict.
ssh_host() { # <remote command...>
  ssh -tt -i "$SSH_KEY" -o IdentitiesOnly=yes -o ConnectTimeout=20 \
      -o UserKnownHostsFile="$SSH_KNOWN" -o StrictHostKeyChecking=yes "$HOST" "$@"
}
# Echoed to the terminal as it runs, so a sudo prompt is never hidden in a file.
if ! ssh_host "$INVENTORY" 2>&1 | tee "$WORKDIR/inventory.raw"; then
  hold "The host inventory could not be read. Nothing was changed; the installed chain operator and its sudo access are required."
fi
tr -d '\r' < "$WORKDIR/inventory.raw" > "$WORKDIR/inventory.txt"
LIVE_COMMIT=$(awk '$1=="RELEASE_HEALTH_PASS"{print $2}' "$WORKDIR/inventory.txt" | tail -n1)
[ -n "$LIVE_COMMIT" ] || hold "The host did not report a verified live release. Nothing was changed."
predecessor_ok "$LIVE_COMMIT" \
  || hold "The live release is $LIVE_COMMIT, not the pinned predecessor $PREDECESSOR_SHORT. Refusing to replace an unexpected release."

if ! ssh_host "readlink $STORE/live" 2>&1 | tee "$WORKDIR/live-link.raw"; then
  hold "The live release pointer could not be read on the host. Nothing was changed."
fi
# The pty echoes the command line first; the pointer is the last non-empty line.
LIVE_DIGEST=$(tr -d '\r' < "$WORKDIR/live-link.raw" | grep -E '^releases/[0-9a-f]{64}/web$' | tail -n1 | sed 's|^releases/||; s|/web$||')
[ ${#LIVE_DIGEST} -eq 64 ] || hold "The live pointer does not name a signed release. Nothing was changed."
case "$LIVE_DIGEST" in *[!0-9a-f]*) hold "The live pointer is not a release digest. Nothing was changed." ;; esac
pass "Verified live release $LIVE_DIGEST (commit $LIVE_COMMIT)"
# The packet the chain prepares binds this exact release as its parent, so the
# recorded digest is what the signed predecessor identity is checked against.
printf 'PREDECESSOR %s %s\n' "$LIVE_DIGEST" "$PREDECESSOR" > "$WORKDIR/predecessor.txt"

# ---------------------------------------------------------------------------
# 3. Build twice, run the suite, assert the artifact
# ---------------------------------------------------------------------------
section "Build, regression suite and reproducible artifact"
npm ci --legacy-peer-deps --include=optional --no-audit --no-fund --silent > "$WORKDIR/ci.log" 2>&1 \
  || fail_with "$WORKDIR/ci.log" "npm ci failed."
npm run lint > "$WORKDIR/lint.log" 2>&1 || fail_with "$WORKDIR/lint.log" "TypeScript lint failed."
npm test > "$WORKDIR/test.log" 2>&1 || fail_with "$WORKDIR/test.log" "The unit suite failed."
pass "Lint and unit tests"
npx vite build --outDir dist-a --base=/ --emptyOutDir > "$WORKDIR/build-a.log" 2>&1 \
  || fail_with "$WORKDIR/build-a.log" "First build failed."
npx vite build --outDir dist-b --base=/ --emptyOutDir > "$WORKDIR/build-b.log" 2>&1 \
  || fail_with "$WORKDIR/build-b.log" "Second build failed."
rm -rf dist-a/backup-tool dist-b/backup-tool
inventory() { (cd "$1" && find . -type f | sort | while read -r f; do printf '%s  %s\n' "$(sha "$f")" "$f"; done); }
inventory dist-a > "$WORKDIR/inv-a.txt"
inventory dist-b > "$WORKDIR/inv-b.txt"
cmp -s "$WORKDIR/inv-a.txt" "$WORKDIR/inv-b.txt" || hold "Two clean builds produced different bytes."
DIST="$SRC/dist-a"
ARTIFACT=$(sha "$WORKDIR/inv-a.txt")
pass "Reproducible artifact ($(wc -l < "$WORKDIR/inv-a.txt" | tr -d ' ') files, inventory $ARTIFACT)"
for required in index.html sw.js manifest.webmanifest; do
  [ -f "$DIST/$required" ] || hold "dist is missing $required"
done
if (cd "$DIST" && find . -type f | sed 's|^\./||' | grep -vE '^(index\.html|sw\.js|manifest\.webmanifest|assets/|icons/)'); then
  hold "Unexpected file in dist; only entrypoints, assets/ and icons/ may ship."
fi
ENTRY=$(grep -o 'src="/assets/[A-Za-z0-9_.-]*\.js"' "$DIST/index.html" | head -n1 | sed 's|src="||;s|"||')
[ -n "$ENTRY" ] || hold "No single entry script in the built index.html."
[ -f "$DIST$ENTRY" ] || hold "The entry script $ENTRY is not in the build."
grep -q -- "$STAMP" "$DIST$ENTRY" || hold "The entry script does not carry the release stamp $STAMP."
pass "Dist contract, entry $ENTRY, stamped $STAMP"

# ---------------------------------------------------------------------------
# 4. Reviewed signed-chain runner, kept outside the scratch tree
# ---------------------------------------------------------------------------
section "Reviewed signed-chain runner"
python3 -I scripts/release/package-contabo-chain.py "$WORKDIR/pf-release" \
  || hold "Cannot generate the signed-chain runner."
mkdir -p "$STATE"
RUNNER_FILE="$STATE/pf-release-$STAMP.command"
cp "$WORKDIR/pf-release" "$RUNNER_FILE"
chmod 0700 "$RUNNER_FILE"
pass "Runner $(sha "$RUNNER_FILE") at $RUNNER_FILE"

# ---------------------------------------------------------------------------
# 5. Signed prepare, then activation, with precise interrupted-state handling
# ---------------------------------------------------------------------------
section "Signed prepare: backup verification, isolated restore rehearsal, seal"
PREVIOUS=$(last_release "$LOG")
if [ -n "$PREVIOUS" ]; then
  pass "Live receipt recorded: $PREVIOUS"
else
  note "No receipt in $LOG yet; this launcher will start the record."
fi

if [ "${1:-}" = "rollback" ]; then
  [ -n "$PREVIOUS" ] || hold "No recorded release to roll back from. Pass the live release id and seal explicitly: $RUNNER_FILE rollback <id> <seal>"
  RB_ID=${PREVIOUS%% *}
  RB_REST=${PREVIOUS#* }
  RB_SEAL=${RB_REST%% *}
  RB_COMMIT=${RB_REST#* }
  section "Rollback of the live release"
  printf 'Rolling back %s (commit %s) to its signed predecessor.\n' "$RB_ID" "$RB_COMMIT"
  if ! "$RUNNER_FILE" rollback "$RB_ID" "$RB_SEAL" 2>&1 | tee "$WORKDIR/chain.out"; then
    hold "$(hold_guidance "$(cat "$WORKDIR/chain.out")")"
  fi
  printf '\nRolled back. The live pointer now selects the signed predecessor;\n'
  printf 'every release tree, seal and the encrypted backup are retained.\n'
  exit 0
fi

run_chain() {
  if [ "$1" = "--prepare-only" ]; then
    "$RUNNER_FILE" prepare "$DIST" "$CANDIDATE" 2>&1 | tee "$WORKDIR/chain.out"
  else
    printf '\nThe chain verifies the encrypted backup and rehearses the restore\n'
    printf 'before it asks you to type ACTIVATE. Nothing is activated without it.\n\n'
    "$RUNNER_FILE" release "$DIST" "$CANDIDATE" 2>&1 | tee "$WORKDIR/chain.out"
  fi
}
if ! run_chain "${1:-}"; then
  # An idempotent re-run is not a failure: the commit is already live.
  if grep -q 'COMMIT_ALREADY_ACTIVE' "$WORKDIR/chain.out"; then
    pass "The candidate commit is already the live release; nothing changed."
    exit 0
  fi
  hold "$(hold_guidance "$(cat "$WORKDIR/chain.out")")"
fi
PREPARED=$(parse_prepared "$WORKDIR/chain.out")
[ -n "$PREPARED" ] || hold "The chain did not report a release id and seal."
RELEASE_ID=${PREPARED% *}
SEAL=${PREPARED#* }
pass "Release $RELEASE_ID seal $SEAL"

if [ "${1:-}" = "--prepare-only" ]; then
  mkdir -p "$STATE"
  printf '%s %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RELEASE_ID" "$SEAL" "$CANDIDATE" >> "$LOG.prepared"
  chmod 600 "$LOG.prepared"
  cp "$WORKDIR/predecessor.txt" "$STATE/predecessor-$STAMP.txt" 2>/dev/null || true
  printf '\nPREPARED %s\nSEAL     %s\nPARENT   %s\n' "$RELEASE_ID" "$SEAL" "$LIVE_DIGEST"
  printf 'Prepared and sealed, not activated. Recorded in %s.prepared\n' "$LOG"
  printf 'The signed predecessor above was verified through the host chain.\n'
  printf 'Activation is a separate, explicit owner decision.\n'
  exit 0
fi

# ---------------------------------------------------------------------------
# 6. Live verification of the served artifact
# ---------------------------------------------------------------------------
section "Live verification of the served artifact"
fetch() { curl -q --fail --silent --show-error --compressed --connect-timeout 8 --max-time 30 -o "$2" "$ORIGIN$1"; }
fetch "/" "$WORKDIR/live-index.html" || hold "The served entry page did not respond."
fetch "/sw.js" "$WORKDIR/live-sw.js" || hold "The served service worker did not respond."
fetch "/manifest.webmanifest" "$WORKDIR/live-manifest" || hold "The served manifest did not respond."
fetch "$ENTRY" "$WORKDIR/live-entry.js" || hold "The served entry script did not respond."
[ "$(sha "$DIST/index.html")" = "$(sha "$WORKDIR/live-index.html")" ] || hold "The served index.html does not match the build."
[ "$(sha "$DIST/sw.js")" = "$(sha "$WORKDIR/live-sw.js")" ] || hold "The served service worker does not match the build."
[ "$(sha "$DIST/manifest.webmanifest")" = "$(sha "$WORKDIR/live-manifest")" ] || hold "The served manifest does not match the build."
[ "$(sha "$DIST$ENTRY")" = "$(sha "$WORKDIR/live-entry.js")" ] || hold "The served entry script does not match the build."
grep -q -- "$STAMP" "$WORKDIR/live-entry.js" || hold "The live entry script is not stamped $STAMP."
pass "Live HTML, service worker, manifest and entry script match the artifact byte for byte"
if curl -q --fail --silent --show-error --connect-timeout 8 --max-time 20 -o /dev/null \
    -H "apikey: $VITE_SUPABASE_ANON_KEY" "$VITE_SUPABASE_URL/auth/v1/health"; then
  pass "Live Auth health reachable at the release backend"
else
  note "The Auth probe did not return 200; the host health timer still verifies the API and database contract."
fi

# ---------------------------------------------------------------------------
# 7. Receipt and the exact rollback command for THIS release
# ---------------------------------------------------------------------------
section "Release receipt"
mkdir -p "$STATE"
printf '%s %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RELEASE_ID" "$SEAL" "$CANDIDATE" >> "$LOG"
chmod 600 "$LOG"
cp "$WORKDIR/inv-a.txt" "$STATE/artifact-$STAMP.txt"
pass "Recorded in $LOG"

printf '\nACTIVE   %s\nCOMMIT   %s\nARTIFACT %s\n' "$RELEASE_ID" "$CANDIDATE" "$ARTIFACT"
printf 'ROLLBACK (rolls this release back to its signed predecessor):\n'
printf '  %s\n' "$(rollback_line "$RUNNER_FILE" "$RELEASE_ID" "$SEAL")"
printf '\nThe chain keeps the previous release tree, its seal and the encrypted\n'
printf 'backup; a rollback moves the pointer only and deletes no data.\n'
