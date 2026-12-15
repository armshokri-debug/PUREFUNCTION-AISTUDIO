#!/bin/bash
# PF-Contabo-P0-Hotfix.command
#
# Self-contained macOS launcher for the P0 Head Coach synchronization hotfix.
# Pinned source: 3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34. Its parent is the
# active release 2f3134f, which the signed chain reads from the live pointer.
#
# Order of work:
#   1. verify the pinned commit, the installed signing key and the SSH trust
#   2. resolve the existing production connection configuration with no prompts
#   3. build the candidate twice and prove both builds are byte-identical
#   4. run the full regression suite and assert the dist contract
#   5. generate the reviewed signed-chain runner from the pinned sources
#   6. run the signed prepare (encrypted-backup verification, isolated restore
#      rehearsal, seal) and then activate, after the chain's typed ACTIVATE
#   7. verify the served bytes against the built artifact, byte for byte
#   8. record the release id/seal and print the exact rollback command
#
# It never writes to a database, never merges, and activates nothing until the
# chain itself asks you to type ACTIVATE.
#
# Usage:
#   bash PF-Contabo-P0-Hotfix.command                 # build, prepare, activate, verify
#   bash PF-Contabo-P0-Hotfix.command --prepare-only  # stop at the signed seal
#   bash PF-Contabo-P0-Hotfix.command rollback <release-id> <seal>
set -euo pipefail

PIN=3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34
STAMP=${PIN:0:7}
ORIGIN=https://app.pure-function.com
STATE="$HOME/.pure-function-release"
LOG="$STATE/releases.log"
KEY="$STATE/owner-ed25519.pem"
SSH_DIR="$HOME/.ssh"
SSH_KEY="$SSH_DIR/purefunction_contabo_v2"
SSH_KNOWN="$SSH_DIR/known_hosts"

pass() { printf 'PASS  %s\n' "$*"; }
note() { printf 'NOTE  %s\n' "$*"; }
hold() { printf 'HOLD  %s\n' "$*" >&2; exit 1; }
section() { printf '\n== %s\n' "$*"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
fail_with() { tail -n 40 "$1" 2>/dev/null || true; hold "$2"; }

# ---------------------------------------------------------------- 0. platform
section "Platform and tools"
[ "$(uname -s)" = "Darwin" ] || hold "This launcher runs on macOS."
for tool in git node npm python3 curl shasum openssl ssh ssh-keygen rsync; do
  command -v "$tool" >/dev/null || hold "Missing required tool: $tool"
done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || hold "Node 22 or later is required (found $(node -v))."
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' \
  || hold "Python 3.11 or later is required."
pass "macOS, Node $(node -v), Python $(python3 -V 2>&1 | awk '{print $2}')"

case "${1:-}" in
  rollback) [ $# -eq 3 ] || hold "Usage: $0 rollback <release-id-sha256> <seal-sha256>" ;;
  --prepare-only|"") ;;
  *) hold "Unknown argument: ${1}" ;;
esac

# --------------------------------------------------- 1. signing + SSH identity
section "Installed signing infrastructure"
[ -f "$KEY" ] || hold "Missing enrolled signing key at $KEY (run PF-Contabo-Release-Setup.command first)."
[ "$(stat -f '%Lp' "$KEY")" = "600" ] || hold "The signing key must be mode 0600."
grep -q -- 'BEGIN ENCRYPTED PRIVATE KEY' "$KEY" || grep -q -- 'BEGIN PRIVATE KEY' "$KEY" \
  || hold "The signing key is not a PEM private key."
[ -f "$SSH_KEY" ] || hold "Missing Contabo SSH identity at $SSH_KEY."
[ "$(stat -f '%Lp' "$SSH_KEY")" != "644" ] || note "The SSH identity is world-readable; 0600 is recommended."
[ -f "$SSH_KNOWN" ] || hold "Missing pinned known_hosts at $SSH_KNOWN."
ssh-keygen -F 66.94.122.150 -f "$SSH_KNOWN" >/dev/null 2>&1 \
  || hold "The pinned Contabo host key is not in $SSH_KNOWN."
pass "Owner key and pinned Contabo host key present"

# --------------------------------------------------------------- 2. repository
section "Pinned source tree"
REPO=$(cd "$(dirname "$0")" && pwd)
git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1 || hold "Run this from the Pure Function checkout."
if ! git -C "$REPO" cat-file -e "$PIN^{commit}" 2>/dev/null; then
  git -C "$REPO" fetch --no-tags --quiet origin '+refs/heads/*:refs/remotes/origin/*' \
    || hold "Cannot fetch the repository."
fi
[ "$(git -C "$REPO" rev-parse "$PIN^{commit}")" = "$PIN" ] || hold "Pinned commit $PIN is not available."
git -C "$REPO" worktree prune
WORK=$(mktemp -d "${TMPDIR:-/tmp}/pf-p0-hotfix.XXXXXX")
cleanup() {
  git -C "$REPO" worktree remove --force "$WORK/src" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
git -C "$REPO" worktree add --detach --quiet "$WORK/src" "$PIN" || hold "Cannot create the pinned worktree."
SRC="$WORK/src"
[ "$(git -C "$SRC" rev-parse HEAD)" = "$PIN" ] || hold "The worktree is not at the pinned commit."
[ -z "$(git -C "$SRC" status --porcelain)" ] || hold "The pinned worktree is not clean."
TREE=$(git -C "$SRC" rev-parse 'HEAD^{tree}')
pass "Checkout $PIN (tree $TREE)"

# -------------------------------------------- 3. production connection config
section "Production connection configuration"
# These publishable values are public by design and already ship in every
# browser bundle, so they are resolved without prompts: an owner-maintained file
# wins, otherwise they are read back from the active release and cross-checked.
# The error endpoint stays unset: the receiver is not part of this hotfix.
ENV_FILE="$STATE/frontend.env"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
if [ -z "${VITE_SUPABASE_URL:-}" ] || [ -z "${VITE_SUPABASE_ANON_KEY:-}" ]; then
  python3 - "$ORIGIN" "$WORK/live" <<'PY' || hold "Could not resolve the production connection configuration; write $ENV_FILE with VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY."
import base64, json, os, re, sys, urllib.request
origin, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
def get(path):
    with urllib.request.urlopen(origin + path, timeout=25) as response:
        return response.read()
entry = re.findall(r'<script[^>]*\bsrc="(/assets/[A-Za-z0-9_.-]+\.js)"', get('/').decode('utf8', 'replace'))
if len(entry) != 1:
    sys.exit(1)
js = get(entry[0]).decode('utf8', 'replace')
urls = {m.group(0) for m in re.finditer(r'https://[a-z0-9]{15,}\.supabase\.co', js)}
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
if len(urls) != 1 or len(keys) != 1:
    sys.exit(1)
url, key = urls.pop(), keys.pop()
with open(os.path.join(out, 'frontend.env'), 'w') as handle:
    handle.write('VITE_SUPABASE_URL=%s\nVITE_SUPABASE_ANON_KEY=%s\n' % (url, key))
PY
  mkdir -p "$STATE"
  cp "$WORK/live/frontend.env" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  # shellcheck disable=SC1090
  . "$ENV_FILE"
fi
case "${VITE_SUPABASE_URL:-}" in
  https://*.supabase.co) ;;
  *) hold "VITE_SUPABASE_URL must be the https project URL (found ${VITE_SUPABASE_URL:-empty})." ;;
esac
[ -n "${VITE_SUPABASE_ANON_KEY:-}" ] || hold "VITE_SUPABASE_ANON_KEY is empty."
unset VITE_ERROR_ENDPOINT || true
export VITE_SUPABASE_URL VITE_SUPABASE_ANON_KEY
export GITHUB_SHA="$PIN"   # deterministic build stamp for this exact commit
pass "Connection ${VITE_SUPABASE_URL} (key fingerprint $(printf '%s' "$VITE_SUPABASE_ANON_KEY" | shasum -a 256 | cut -c1-12))"

# ---------------------------------------------------- 4. build and reproduce
section "Build, regression suite and reproducible artifact"
cd "$SRC"
npm ci --legacy-peer-deps --include=optional --no-audit --no-fund --silent > "$WORK/ci.log" 2>&1 \
  || fail_with "$WORK/ci.log" "npm ci failed."
npm run lint > "$WORK/lint.log" 2>&1 || fail_with "$WORK/lint.log" "TypeScript lint failed."
npm test > "$WORK/test.log" 2>&1 || fail_with "$WORK/test.log" "The unit suite failed."
pass "Lint and unit tests"

npx vite build --outDir dist-a --base=/ --emptyOutDir > "$WORK/build-a.log" 2>&1 \
  || fail_with "$WORK/build-a.log" "First build failed."
npx vite build --outDir dist-b --base=/ --emptyOutDir > "$WORK/build-b.log" 2>&1 \
  || fail_with "$WORK/build-b.log" "Second build failed."
# backup-tool is served from a separate, separately maintained webroot.
rm -rf dist-a/backup-tool dist-b/backup-tool
inventory() {
  (cd "$1" && find . -type f | sort | while read -r f; do printf '%s  %s\n' "$(sha "$f")" "$f"; done)
}
inventory dist-a > "$WORK/inv-a.txt"
inventory dist-b > "$WORK/inv-b.txt"
cmp -s "$WORK/inv-a.txt" "$WORK/inv-b.txt" || hold "Two clean builds produced different bytes."
DIST="$SRC/dist-a"
ARTIFACT=$(sha "$WORK/inv-a.txt")
pass "Reproducible artifact ($(wc -l < "$WORK/inv-a.txt" | tr -d ' ') files, inventory $ARTIFACT)"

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

# ------------------------------------------------- 5. reviewed chain runner
section "Reviewed signed-chain runner"
python3 -I scripts/release/package-contabo-chain.py "$WORK/pf-release" \
  || hold "Cannot generate the signed-chain runner."
chmod 0755 "$WORK/pf-release"
mkdir -p "$STATE"
RUNNER_FILE="$STATE/pf-release-$STAMP.command"
cp "$WORK/pf-release" "$RUNNER_FILE"
chmod 0700 "$RUNNER_FILE"
pass "Runner $(sha "$RUNNER_FILE") at $RUNNER_FILE"

if [ "${1:-}" = "rollback" ]; then
  section "Requested rollback"
  exec "$RUNNER_FILE" rollback "$2" "$3"
fi

# ------------------------------------------------------------ 6. signed release
section "Signed prepare: backup verification, isolated restore rehearsal, seal"
PREV_ID=""
PREV_SEAL=""
if [ -f "$LOG" ]; then
  PREV_ID=$(awk 'NF==4{print $2}' "$LOG" | tail -n1)
  PREV_SEAL=$(awk 'NF==4{print $3}' "$LOG" | tail -n1)
fi
if [ ${#PREV_ID} -eq 64 ] && [ ${#PREV_SEAL} -eq 64 ]; then
  pass "Recorded predecessor $PREV_ID"
else
  note "No predecessor in $LOG; keep the previous release's exit receipt for rollback."
fi

if [ "${1:-}" = "--prepare-only" ]; then
  "$RUNNER_FILE" prepare "$DIST" "$PIN" | tee "$WORK/release.out"
else
  printf '\nThe chain verifies the encrypted backup and rehearses the restore\n'
  printf 'before it asks you to type ACTIVATE. Nothing is activated without it.\n\n'
  "$RUNNER_FILE" release "$DIST" "$PIN" | tee "$WORK/release.out"
fi
RELEASE_ID=$(awk '$1=="PF_PREPARED"{print $2}' "$WORK/release.out" | tail -n1)
SEAL=$(awk '$1=="PF_PREPARED"{print $3}' "$WORK/release.out" | tail -n1)
[ ${#RELEASE_ID} -eq 64 ] && [ ${#SEAL} -eq 64 ] || hold "The chain did not report a release id and seal."
pass "Release $RELEASE_ID seal $SEAL"

if [ "${1:-}" = "--prepare-only" ]; then
  printf '\nPrepared only. Re-run this launcher without --prepare-only to activate:\n'
  printf 'the chain reuses the prepared seal while the backup and policy are unchanged.\n'
  exit 0
fi

# --------------------------------------------------------------- 7. health gate
section "Live verification of the served artifact"
fetch() { curl -q --fail --silent --show-error --compressed --connect-timeout 8 --max-time 30 -o "$2" "$ORIGIN$1"; }
fetch "/" "$WORK/live-index.html" || hold "The public entry page did not respond."
fetch "/sw.js" "$WORK/live-sw.js" || hold "The served service worker did not respond."
fetch "/manifest.webmanifest" "$WORK/live-manifest" || hold "The served web manifest did not respond."
fetch "$ENTRY" "$WORK/live-entry.js" || hold "The served entry script did not respond."

[ "$(sha "$DIST/index.html")" = "$(sha "$WORK/live-index.html")" ] || hold "The served index.html does not match the build."
[ "$(sha "$DIST/sw.js")" = "$(sha "$WORK/live-sw.js")" ] || hold "The served service worker does not match the build."
[ "$(sha "$DIST/manifest.webmanifest")" = "$(sha "$WORK/live-manifest")" ] || hold "The served manifest does not match the build."
[ "$(sha "$DIST$ENTRY")" = "$(sha "$WORK/live-entry.js")" ] || hold "The served entry script does not match the build."
grep -q -- "$STAMP" "$WORK/live-entry.js" || hold "The live entry script is not stamped $STAMP."
pass "Live HTML, service worker, manifest and entry script match the artifact byte for byte"

if curl -q --fail --silent --show-error --connect-timeout 8 --max-time 20 -o /dev/null "$ORIGIN/auth/v1/health"; then
  pass "Auth boundary reachable"
else
  note "The unauthenticated Auth probe did not return 200; the host health timer still verifies the API and database contract."
fi

# ------------------------------------------------------------ 8. receipt + exit
section "Release receipt"
mkdir -p "$STATE"
printf '%s %s %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RELEASE_ID" "$SEAL" "$PIN" >> "$LOG"
chmod 600 "$LOG"
cp "$WORK/inv-a.txt" "$STATE/artifact-$STAMP.txt"
pass "Recorded in $LOG"

printf '\nACTIVE   %s\nCOMMIT   %s\nARTIFACT %s\n' "$RELEASE_ID" "$PIN" "$ARTIFACT"
printf 'ROLLBACK if ever needed:\n'
if [ ${#PREV_SEAL} -eq 64 ]; then
  printf '  %s rollback %s %s\n' "$RUNNER_FILE" "$PREV_ID" "$PREV_SEAL"
else
  printf '  %s rollback <predecessor-release-id> <predecessor-seal>\n' "$RUNNER_FILE"
  printf '  Both values are in the exit receipt of the release this hotfix replaced.\n'
fi
printf '\nThe signed chain keeps the previous release tree, its seal and the\n'
printf 'encrypted backup; a rollback moves the pointer only.\n'
