# Cross-client group workout move — final atomic RPC design and audit

Status: repository-only implementation and isolated tests. This work is prepared
as a separate stacked PR on top of PR #149 (head `601ac19`, base `main`
`e08281e`) and does not modify #149. No merge, deployment, production database
change, SQL execution against a real database, email or DNS change was performed.

## 1. Problem

PR #148 added moving a selection of workouts between two clients by changing
`client_id` in place. PR #149 made one cross-client move atomic with a single
conditional `UPDATE` and temporarily restricted cross-client Move to one workout
at a time, because `recordSync` sends each row whose `client_id` changed as an
independent `PATCH`; a second-row failure could leave a partial move. The UI
must not send several independent PATCH requests for one group move.

## 2. Additive proposal

`supabase/proposals/cross_client_workout_move.sql` adds exactly one function,
`public.pf_move_workouts_between_clients(p_source_client text,
p_destination_client text, p_source_version timestamptz,
p_destination_version timestamptz, p_moves jsonb)`, and grants it to
`authenticated` only (never `anon`/`PUBLIC`). No table, column, policy, trigger,
row or data shape is added or removed. `cross_client_workout_move_rollback.sql`
only drops that function; it deletes or changes no data.

Contract:

- Server-side authorization checks `private.can_manage_client` for **both**
  source and destination clients before locking and again after locking the
  client rows.
- Expected version of **both** client rows (`clients.updated_at`) and the
  expected version (`workouts.updated_at`) of **every** moved workout are
  required; any mismatch rejects the whole call with `PT409`.
- Deterministic lock order: client rows are locked `ORDER BY id FOR UPDATE`,
  then workout rows are locked in `ORDER BY id` order before any update.
- Every destination day must be empty. A concurrently occupied destination date
  rejects the whole call with `23505` (the unique `(client_id, date)` constraint
  remains a second guard).
- Every source workout must be `planned` with no recorded result, including a
  weight-only logged load (`loggedSets[].kg` differs from `block.loadKg`),
  completed/reps/duration sets, RPE, pain, client note, session RPE/feedback or
  `completedAt`. Protected work rejects the whole call with `PT409` and message
  `Workout has recorded results`.
- All moves commit in one database statement/transaction or none do. Workout
  IDs, all workout data fields and prescription notes stay intact; only
  `client_id`, `date` and `data.date` change. The server returns each row's new
  `updated_at` version.
- The exact already-committed request is idempotent: it returns the existing
  server versions without another write or duplicate row.
- Private coach notes (`coach_notes_secure`), assessments (`clients.data`) and
  messages (`coach_messages`) are never selected, copied or modified by the
  function. The old `messages` table is not referenced; the active table is
  `coach_messages`.

## 3. Client integration and safe activation gate

- `src/cloud/groupWorkoutMove.ts` calls the RPC once, validates every
  acknowledgement, commits local state only after confirmation, and resolves an
  ambiguous response with an exact readback of all moved rows (destination
  client, target date, identical data, server versions). It never falls back to
  per-row PATCH requests.
- `useClientsStore.ts` adds `moveWorkoutGroupBetweenClients` which uses only that
  RPC and pre-checks the moved rows' acknowledged baselines; `recordSync.ts`
  now holds multiple changed-`client_id` rows instead of sending several
  independent PATCHes in one round (single-row moves keep the #149 path).
- Cross-client moves stay single-workout by default. The group path is enabled
  only when `VITE_CROSS_CLIENT_MOVE_RPC=true` is present in the build, so it
  stays off in Production until the SQL proposal is installed and the owner
  approves activation. Same-client multi-day moves are unchanged.
- If the flag is on but the RPC is missing (`PGRST202`), the operation fails
  cleanly with "not enabled on this server" and leaves local state untouched.
- Browser coverage builds a separate bundle with the flag on and runs against
  the synthetic mock; the normal build keeps the #149 single-workout behavior.

## 4. Isolated test coverage

- `supabase/qa/tests/cross-client-workout-move.cjs` (PGlite, disposable
  PostgreSQL WASM; added to `scripts/qa/portable-pg-acceptance.sh`): multi-row
  success with stable IDs/new versions and unchanged total row count; both-side
  client version checks; stale workout version; occupied destination/whole-batch
  rollback; protected second row; every recorded-result shape including
  weight-only edited load (prescribed-equal loads allowed); permission for both
  sides, revoked assignment, delivering-only/client/anon/outsider denial; invalid
  input; idempotent repeated request; private notes/messages/assessment data
  unchanged and no marker copied into workouts; deterministic lock clauses in
  the function definition; rollback drops only the function and preserves moved
  rows and private records.
- `src/cloud/__tests__/groupWorkoutMove.test.ts`: one RPC call, acknowledgement
  completeness, second-row conflict rollback, protected/weight-only guard,
  occupied destination, stale client, revoked permission, missing version,
  network drop before commit, lost response after commit resolved by exact
  readback, lost response with failed readback (no false success), idempotent
  retry, sudden exit mid-request, and no local mutation before confirmation.
- `src/cloud/__tests__/recordSync.test.ts`: several cross-client changed rows in
  one round are held with zero PATCH writes; a single cross-client row still
  uses one versioned update.
- `e2e/cross-client-group-move.cjs` (Chromium and WebKit, synthetic accounts and
  in-memory API, gated build): UI group move with one RPC call and zero workout
  PATCHes; concurrent destination fill; permission revoked between preview and
  confirm; network drop before commit; second-row failure; stale client; lost
  response after commit resolved by readback; lost response with failed
  readback; sudden page close after server commit; two fresh-session readbacks;
  idempotent repeat; unchanged notes/messages/assessments and no private marker
  in moved workout data.
- `src/lib/__tests__/workoutSelection.test.ts` covers the gated multi preview
  and weight-only all-or-nothing protection.

## 5. Owner gates and unknown items

1. Apply `supabase/proposals/cross_client_workout_move.sql` only in an approved
   isolated rehearsal and then a separately approved production SQL window.
   Real SQL execution has not been performed here.
2. Build/activate the frontend with `VITE_CROSS_CLIENT_MOVE_RPC=true` only after
   the SQL is installed and the owner approves; a normal build keeps single
   cross-client moves.
3. Rollback: dropping the RPC preserves every moved workout/client/note/message
   row; rebuild without the flag (or leave the flag off) so the UI stays on the
   single-workout path. Do not run destructive schema rollback.
4. UNKNOWN until further evidence: installed production PostgreSQL version and
   RLS/policy state, real two-connection contention/lock timing, live load
   performance, and real-account acceptance. PGlite proves the function contract
   in an isolated PostgreSQL engine, not a production or multi-connection run.
5. Backup/restore, deployment and release status remain unchanged from the
   Contabo release records; no production operation was performed.
