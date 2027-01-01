#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
prefix="$(mktemp -d)"
trap 'rm -rf "$prefix"' EXIT
npm install --prefix "$prefix" --no-save --ignore-scripts @electric-sql/pglite@0.6.2
export PF_TEST_PGLITE_MODULE="$prefix/node_modules/@electric-sql/pglite"
for test in phase1-coach-acceptance head-coach-incident coach-feedback-acceptance roster-read-model-acceptance trainer-program-save shared-client-roster-status cross-client-workout-move; do
  node "supabase/qa/tests/$test.cjs"
done
