#!/usr/bin/env bash
# Owner-run, READ-ONLY schema diagnostic for the self-hosted Contabo database.
#
# Purpose: capture the exact deployed authorization contract of the active
# Contabo release (policies + authorization functions) so SQL proposals are
# written against the real production truth instead of the Supabase Cloud
# snapshot. Exports schema DDL only — absolutely no user rows, no credentials.
#
# Usage (on the machine that can reach the Contabo database):
#   CONTABO_DB_URL='postgresql://...?sslmode=require' bash contabo-schema-diagnostic.sh [output-dir]
#
# The connection string is read from the environment and never written to
# disk or logged. Output is a timestamped folder of text files only.
set -euo pipefail

: "${CONTABO_DB_URL:?Set CONTABO_DB_URL to the read-only connection string}"
OUT="${1:-contabo-schema-diagnostic-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
umask 077

# Refuse anything that is not a postgres/postgresql URL with required SSL.
node - "$CONTABO_DB_URL" <<'NODE'
const url = new URL(process.argv[1]);
if (!['postgresql:', 'postgres:'].includes(url.protocol)) process.exit(1);
if (process.env.SSLMODE_CHECK !== 'skip' && url.searchParams.get('sslmode') !== 'require') process.exit(1);
NODE

PSQL=(psql --dbname="$CONTABO_DB_URL" -X -v ON_ERROR_STOP=1 -At)

# 1. Full schema-only DDL (no rows, no owners, no ACLs).
PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=60000' \
  pg_dump --dbname="$CONTABO_DB_URL" --schema-only --format=plain \
  --schema=public --schema=private --no-owner --no-privileges \
  --file "$OUT/schema-only.sql"
test -s "$OUT/schema-only.sql"
echo "schema-only.sql written ($(wc -c < "$OUT/schema-only.sql") bytes)"

# 2. Every RLS policy with its exact predicate.
"$PSQL[@]" -c "SELECT tablename, policyname, cmd, qual, with_check
  FROM pg_policies WHERE schemaname='public' ORDER BY tablename, policyname" \
  > "$OUT/policies.txt"
echo "policies.txt written ($(grep -c . "$OUT/policies.txt") policies)"

# 3. Every authorization-relevant function, full definition.
"$PSQL[@]" -c "SELECT pg_get_functiondef(p.oid) FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private'
  ORDER BY p.proname" > "$OUT/private-functions.sql"
"$PSQL[@]" -c "SELECT p.proname, pg_get_function_arguments(p.oid)
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND (p.proname LIKE 'pf_%' OR p.proname LIKE 'save_%')
  ORDER BY p.proname" > "$OUT/public-rpc-signatures.txt"
echo "private-functions.sql and public-rpc-signatures.txt written"

# 4. Table and column inventory (names only, no data).
"$PSQL[@]" -c "SELECT table_name, column_name, data_type
  FROM information_schema.columns
  WHERE table_schema = 'public'
  ORDER BY table_name, ordinal_position" > "$OUT/table-columns.txt"
echo "table-columns.txt written"

echo "DONE: diagnostics in $OUT — share these files, never the connection string."
