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
- Rollback path: `DROP FUNCTION public.pf_roster_summaries();
  DROP FUNCTION public.pf_client_workouts(text, date, int);` — read-only
  functions, no data touched, safe at any time.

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

1. Render nothing; the proposal is single-file and idempotent-guarded.
2. Apply inside one transaction with stop-on-error, mirroring the
   collaboration release convention:
   `BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';
   \i supabase/proposals/roster_read_model.sql` then verify the post-conditions
   (the two functions exist, executable by `authenticated`, not by `anon`;
   `NOTIFY pgrst, 'reload schema'` has run).
3. Run `supabase/qa/tests/roster-read-model-acceptance.cjs` against the
   production-shaped disposable stack used in rehearsal: it asserts RLS parity
   per role (the RPC returns exactly what a direct SELECT returns), the closed
   summary field set, keyset pagination, cross-client invisibility and the
   measured payload ratio (< 10% of the complete-load documents at 100
   clients × 50 workouts).
4. Record the measured bytes and latency from the acceptance output in the
   release log; that number is the baseline the Phase 1 cutover must beat.

## 4. Frontend activation

Use the existing frontend lifecycle (`scripts/release/frontend-lifecycle.py`,
staged then atomically activated by the operator chain). No new procedure: the
candidate is staged to the inactive slot, smoke-checked, and activated only
after the migration in step 3 is verified. The app does not yet call the read
model (the store cutover is a later reviewed change), so activation is safe
independently of step 3 and rollback of the frontend never involves SQL.

## 5. Safe rollback

- Frontend: the existing atomic slot swap plus the journaled rollback of the
  release chain (verified in `frontend-lifecycle.py --rehearse`).
- Read model: drop the two functions (step 0) — the app is not consuming them
  yet, so this is zero-impact and reversible.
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
