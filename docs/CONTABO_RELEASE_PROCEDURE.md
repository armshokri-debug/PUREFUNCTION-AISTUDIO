> **HISTORICAL RELEASE PROCEDURE — DO NOT EXECUTE AS WRITTEN (2026-12-26).** The release steps below are pinned to older commits (including `3e8639d` and `7074caf`) and a prior deployment baseline. They are not a validated release plan for current `main` or the current Contabo Production environment. Do **not** run the old `PF-Contabo-P0-Hotfix.command`, SQL, activation, or rollback commands from this document until a new procedure is reviewed against the current signed live pointer and a fresh Contabo backup/restore receipt. The only newly documented operation that is currently safe to run is the standalone read-only inventory command: `python3 scripts/release/contabo-readonly-inventory.py`.

## Stabilization after 3e8639d

This supersedes earlier launch procedures below for this release. The repository
command builds an artifact only. From a clean pinned checkout with Python 3.10+
and Node 22.14.0 run
`bash PF-Contabo-P0-Hotfix.command --freeze "$(git rev-parse HEAD)" /absolute/previous.zip /absolute/PF.command`.
Use the original Head Coach archive. Its signed predecessor manifest is pinned.
Verify the delivered file checksum independently. Use `bash PF.command --verify`
offline. With no arguments the frozen file only prepares. It uses the existing
Mac key, pinned SSH host and installed backup/restore gates. Keep the seal receipt.

After explicit SQL approval use `--sql`. Review the embedded sql.sql and undo-sql.sql
before authorization. Each file is one transaction with definition and grant guards.
Only with separate activation approval use `--activate`. Stop on any HOLD and
check the live pointer and database before retrying, particularly after lost SSH.
With rollback approval use `--rollback` for the frontend first. The additive RPCs
can remain in place. Separately approved `--undo-sql` requires the baseline active
and matching backup evidence. It retains all programs, memberships and results.
If backup or seal changed, stop for a new rehearsal. No automatic approval.

# Consolidated Contabo release procedure — 2026-12-14

One owner-run procedure covering telemetry activation, the encrypted backup
receipt, restore rehearsal, the additive roster read model, frontend activation
and data-preserving rollback. It reuses the established release architecture
(`scripts/release/`, `scripts/backup/`, `docs/MONITORING_RECEIVER_DEPLOYMENT.md`,
`docs/CONTABO_COLLABORATION_RELEASE.md`) instead of adding a new pipeline.

Everything here is owner action: no step runs unattended, no step touches
production without the owner's hand, and no step is executed by CI against the
live host.

## P0 closure — Head Coach synchronization (2026-12-15)

Independent review of the hotfix `3e8639d` (parent: active release `2f3134f`)
and of the same change carried in PR #106 at `7074caf`. Verified in code, in the
isolated PostgreSQL gate (`supabase/qa/tests/head-coach-incident.cjs`) and in the
browser regression (`e2e/head-coach-incident.cjs`, which first reproduces the
defect with `PF_INCIDENT_BASELINE=1`):

| Guarantee | Evidence |
| --- | --- |
| A held duplicate create never sends its workouts. `dueWorkouts` excludes a workout only when its parent is held **and** has no acknowledged baseline, so a held *update* of an existing client still saves. | `src/cloud/recordSync.ts`; unit case "never writes workouts for a previously held duplicate and still saves other clients" |
| A transfer no longer evicts a client the organization owner can still read; the roster follows RLS. | `src/WorkspaceApp.tsx` (`onTransferred` now only refreshes), verified by the browser transfer journey |
| Canonical identity is matched by the database's `lower(email)` under the caller's own RLS, and only when exactly one visible client matches. | `recoverDuplicateWorkouts` (`ilike` with escaped wildcards + exact compare, `limit(2)`) |
| Recovery is insert-only and atomic: `save_coach_workout_batch` with `expected_version: null`; an occupied date aborts the whole batch with no partial rows; a repeat call is idempotent. | SQL gate: `23505` rollback, repeated acknowledgement equality |
| No overwrite: an existing row is never updated by recovery (`40001` on any versioned payload); only new, planned, never-acknowledged workouts are eligible. | SQL gate; `pushedWorkouts`/`workoutVersions` guards |
| Permissions: a coach without access is refused (`42501`) before and after transfer; a client cannot forge; a foreign-org owner sees nothing; the private Realtime audience is exactly head, trainer and client with identifier-only payloads. | SQL gate assertions; native stack (`isolated` job) |

Two follow-ups found in review, neither a data-safety defect and neither a
release blocker: a held duplicate create **without** workouts still offers a
"Retry this save" control that can only fail again (a "discard duplicate draft"
action is the right affordance), and a successful recovery leaves a review copy
of the just-resolved shadow because `forgetClient` preserves pending drafts.
Both are cosmetic/residue items for the next cycle.

## Two sequenced releases

The signed chain deliberately refuses a candidate whose *repository* diff adds
SQL (`scripts/release/frontend-plan.mjs`: proposals/migrations must be empty
against the pinned baseline) and its stage contract requires
`database: { mode: 'retain' }`. The signed runner itself
(`scripts/release/contabo-mac-release.py`) builds the manifest with
`database="retain"` and requires only the dist contract. Consequences, by
design:

- the **hotfix carries no SQL at all** — release it first;
- the **read model is applied separately** with `psql` (below), and the new
  frontend is backward compatible while it is absent (`rosterReadModel` returns
  null on `PGRST202`/`42883` and the store keeps the bounded complete-load path).

### Prepare the Mac runner once

```bash
python3 scripts/release/package-contabo-chain.py ./pf-release
```

This writes the standalone `./pf-release` (mode `0755`, pinned operator bundle,
SSH identity `~/.ssh/purefunction_contabo_v2`, enrolled signing key). It is the
only file the owner needs on the Mac for either release.

### Preferred: the self-contained hotfix launcher

[`PF-Contabo-P0-Hotfix.command`](../PF-Contabo-P0-Hotfix.command) does the whole
hotfix with one command and no configuration:

```bash
bash PF-Contabo-P0-Hotfix.command
```

It verifies the pinned commit `3e8639d` in a throwaway worktree, confirms the
signed production predecessor **through the installed host chain over SSH**
(

From the trusted Mac checkout, the one-command owner audit is `python3 scripts/release/contabo-readonly-inventory.py`. It uses the existing pinned SSH identity and host fingerprint, verifies the signed active manifest and pointer, refuses pending releases, and prints only the live commit, pointer and manifest SHA-256. It does not call the installed `inventory` command, start services, run recovery, or write receipts.
`contabo-chain-install.py inventory` is strictly read-only: it verifies the signed active manifest and web tree, prints `LIVE_COMMIT` and `LIVE_POINTER`, and refuses a pending release. It does not start systemd timers, run recovery, create locks, or write health/backup evidence; any mismatch, unreachable host or unreadable pointer fails closed before a build), resolves the production
connection values (owner file first, otherwise read back from the active release
and accepted only when exactly one base passes the recorded zero-row PostgREST
probe plus the Auth settings/health probe — no OpenAPI root is required),
builds twice and fails unless both builds are byte-identical, runs lint and the
full unit suite, asserts the dist contract and the release stamp, generates the
reviewed runner from the pinned sources, and runs the signed prepare (encrypted
backup verification, isolated restore rehearsal, seal).
`--prepare-only` is the delivered mode and stops at the seal.
`--config-only` prints the verified backend; `--self-test` runs the offline
logic checks; `rollback` rolls back the live release.

### Release A — P0 hotfix (frontend only, no SQL)

Preferred: `bash PF-Contabo-P0-Hotfix.command` (above). Manual equivalent, if
the launcher is unavailable:

```bash
git checkout 3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34 && npm ci --legacy-peer-deps \
  && npm run lint && npm test && GITHUB_SHA=3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34 \
     VITE_SUPABASE_URL=<contabo url> VITE_SUPABASE_ANON_KEY=<publishable key> \
  npm run build && ./pf-release release dist 3e8639d11d3d9a3fcc99efa2c8dab0852fd5db34
```

### Release B — consolidated PR #106 (read model applied first)

The signed predecessor of this release is whichever release is live when it
runs — after Release A that is the hotfix manifest, which the chain reads from
the live pointer itself; nothing is configured by hand.

```bash
git checkout 7074caf && npm ci --legacy-peer-deps && npm run lint && npm test \
  && GITHUB_SHA=7074caf VITE_SUPABASE_URL=<contabo url> VITE_SUPABASE_ANON_KEY=<publishable key> \
     VITE_ERROR_ENDPOINT=https://<monitor-host>/events npm run build \
  && psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/roster_read_model.sql \
  && ./pf-release release dist 7074caf
```

Apply the read model only in the approved SQL window, after the backup receipt
in §1. If the SQL window is not approved, release B may also ship frontend-only
first and the SQL may follow — the fallback keeps working.

### Rollback (either release)

```bash
./pf-release rollback <release-id-sha256> <seal-sha256>
```

`release-id` and `seal` are printed by the prepare step (`PF_PREPARED <id>
<seal>`); record both with the backup hashes in the exit receipt. Read-model
reversal, if required, is `supabase/proposals/roster_read_model_rollback.sql`
(two `DROP FUNCTION`s; no row is touched).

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
