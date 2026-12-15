# Consolidated Contabo release procedure — 2026-12-14

One owner-run procedure covering telemetry activation, the encrypted backup
receipt, restore rehearsal, the additive roster read model, frontend activation
and data-preserving rollback. It reuses the established release architecture
(`scripts/release/`, `scripts/backup/`, `docs/MONITORING_RECEIVER_DEPLOYMENT.md`,
`docs/CONTABO_COLLABORATION_RELEASE.md`) instead of adding a new pipeline.

Everything here is owner action: no step runs unattended, no step touches
production without the owner's hand, and no step is executed by CI against the
live host.

## 0. Preconditions

- Verified frontend candidate: the reviewed commit's checks green on GitHub,
  including the WebKit browser gate introduced in Phase 0.
- The signed release chain is installed and the permanent chain is healthy
  (`docs/PRODUCTION_STABILIZATION.md`).
- Schema baseline: the collaboration release is already applied. This procedure
  adds only `supabase/proposals/roster_read_model.sql` — two SECURITY INVOKER,
  read-only RPCs. Nothing previously applied is replayed; the proposal's
  preflight refuses to run on a schema it does not recognize (55000) and
  refuses a second application, which makes rehearsal and audit unambiguous.
- Reviewed SQL rollback is `supabase/proposals/roster_read_model_rollback.sql`.
  Keep the previous signed frontend active before removing the read path.

## 1. Encrypted backup verification (before anything else)

1. Take or reuse the most recent full backup per `docs/BACKUP_AND_RECOVERY.md`.
2. Run the offline verifier: `node scripts/backup/verify-and-decrypt.cjs`.
   Record the archive SHA-256 and the plaintext SHA-256 with the date in the
   release log. A release proceeds only with a PASS receipt dated this window.
3. Isolated restore rehearsal: run `scripts/backup/isolated-restore-rehearsal.cjs`
   against a disposable PostgreSQL 17 instance; confirm row counts, Auth
   identities and the Storage inventory match the live inventory counts
   (`supabase/qa/phase1/contabo-coach-inventory.sql`).

## 2. Telemetry activation (P0-1)

1. Deploy the receiver per `docs/MONITORING_RECEIVER_DEPLOYMENT.md`:
   `server/monitor/serve.mjs` behind TLS with `MONITOR_ADMIN_TOKEN` and
   `MONITOR_ALLOWED_ORIGINS` set to the product origins; the ingest token
   stays unset (the browser bundle cannot hold a shared secret; abuse is
   bounded by the receiver's per-address window, body cap, batch cap and
   schema validation).
2. Set `VITE_ERROR_ENDPOINT=https://<monitor-host>/events` in the frontend
   build configuration and rebuild. The app refuses non-https endpoints and
   endpoints with credentials or query strings by construction.
3. Staging acceptance (the same gate CI runs):
   `PF_BROWSER=webkit node e2e/monitor-e2e.cjs <staging dist>` proves the sink
   is wired, payloads carry only the closed allowlist fields, forged payloads
   are refused and the admin read stays closed.
4. Then confirm on the live stack: a deliberately injected staging failure
   appears in `GET /admin/events` within 60 s, with no email, name, note, token
   or workout value in the retained event.

## 3. Read-model migration (owner-approved SQL window)

1. Verify the SHA-256 of both reviewed SQL files against the release package.
2. The proposal owns its transaction and verifies privileges before commit.
   With the approved operator connection, use
   `psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/roster_read_model.sql`.
   Verify the read RPCs through PostgREST after the schema cache reloads.
3. Run `supabase/qa/tests/roster-read-model-acceptance.cjs` against the
   production-shaped disposable stack used in rehearsal: it asserts RLS parity
   per role (the RPC returns exactly what a direct SELECT returns), the closed
   summary field set, keyset pagination, cross-client invisibility and the
   measured payload ratio (< 10% of the complete-load documents at 100
   clients × 50 workouts).
4. Record bytes and the 25-stream PostgREST latency comparison from the
   isolated CI gate. The benchmark uses synthetic rows on loopback.

## 4. Frontend activation

Use the installed signed chain and the existing Mac signing key for the
incremental frontend. The prepare command checks the reviewed parent, verifies
the package hashes and transfers only missing content objects. Preparation
returns a seal. Apply the reviewed SQL and verify scope before separately
authorizing activation of that seal. The manifest uses `database=retain`.

## 5. Safe rollback

- Frontend: the existing atomic slot swap plus the journaled rollback of the
  release chain (verified in `frontend-lifecycle.py --rehearse`).
- Read model: after frontend rollback, run the reviewed rollback SQL if the
  migration itself needs reversal. The new frontend also supports startup on
  the legacy schema while the summary RPC is absent.
- Telemetry: unset `VITE_ERROR_ENDPOINT` and rebuild; the app silently keeps
  events in memory and never retries the dead endpoint beyond its existing
  bounded budget.
- The database rows, notes, contexts, assignments and workout history are never
  touched by this procedure, so no data-preserving migration rollback is
  required beyond the read-model drop.

## Exit receipt (record with date + SHA-256s)

Encrypted backup PASS; restore rehearsal inventory match; live telemetry event
observed with an allowlisted payload only; read-model functions present with
RLS parity evidence; frontend activated atomically with the reviewed SHA.
