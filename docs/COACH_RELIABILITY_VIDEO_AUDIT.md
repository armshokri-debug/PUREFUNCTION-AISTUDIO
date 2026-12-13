# Coach reliability and exercise-video quality — initial incident investigation

Frozen live-source baseline: `acaa89b9c62400c1c2847aae77e0e170badba794`. No production write, deployment, account change, or private client information in this public repository.

## Client creation

The generic fresh-load screen conflates SQLSTATE 40001/PT409 (optimistic version conflict), 42501 (authorization), 23505 (duplicate), and 23503 (missing relation). The old store serializes all changed rows through a single flush and blocks subsequent saves on those codes. A page reload may discard unsaved data. Existing bounded retries cover transient errors only; blind CAS retries are unsafe.

The live Phase 1 read policy delegates to a STABLE SECURITY DEFINER lookup; the real browser's INSERT RETURNING path was not exercised by the older native create tests. That is a candidate failure mechanism, **not** an established cause of any particular trainer's incident. This draft separates insertion from scoped acknowledgement, checks exact ID, owning coach, payload and server version, and refuses conflicting records. Native CI tests old and migrated schemas, concurrent distinct trainers, identical create retries, and conflicting intent. No RLS or database migration in this draft.

Remaining gates: obtain actual origin/build, redacted request method/route/status/SQLSTATE and timestamp from affected session; review live account membership, permissions, schema, unique constraints and limits without exposing personal data. Verify across real supported devices with authorized synthetic accounts. Design row/field-level conflict handling with durable account-scoped recovery, no unconditional overwrite, no duplicates, preserve assessments/workouts/programs. A conflict on one record must not prevent independent safe operations. Do not assume the old hosted app and Contabo have the same backend. Do not share credentials or private logs in this public repository.

## Exercise audit

Imported catalog: 1221 entries, 1221 video mappings, 948 unique sources, 164 shared-source groups (437 mappings). These counts are static inventory, not playback validation. The complete machine-readable per-entry review queue is `exercise-video-audit.json`.

Six reported names exactly match the bundled catalog. "Goblet Front Squat" is not an exact bundled name; inspect custom/overridden exercises and confirm intended variation. The core Goblet Squat borrows an imported video shared with unrelated movements; it is flagged separately, not claimed to be the exact reported exercise. This draft quarantines only the named bad/suspect ID + source pairs without deleting stored rows, changing exercise IDs or touching workout history. Replacements need visual validation of movement, equipment, positioning, range and exact variation, embedding/accessibility and publisher permission. Do not auto-assign by title or visual similarity.

Candidate references (not accepted by visual review): PureGym Cable Face Pull https://www.youtube.com/watch?v=0Po47vvj9g4 ; PureGym Dumbbell Step-Up https://www.youtube.com/watch?v=DxUNi119Qzs ; One-Arm Dumbbell Row https://www.youtube.com/watch?v=dFzUjzfih7k ; seated calf raise guide https://www.muscleandstrength.com/exercises/seated-calf-raise.html ; single-arm landmine row https://fitdistance.io/en/exercises/single-arm-landmine-bent-over-rows ; goblet squat https://barbend.com/dumbbell-goblet-squat/ ; exact-title hip drill https://kysero.io/exercise-library/90-90-back-leg-external-rotation/ . No replacement is considered verified merely from page metadata.

Review all 10 core definitions/aliases and the scoped database exercise overrides in addition to every imported record. Record source, review date, reviewer, exact match, access/embedding, and any approved replacement. Shared-source and coach-reported cases go first. Require individual visual sign-off before claiming a comprehensive correction.

Status: draft, CI and authenticated acceptance pending. Preserve the currently published release until separate approval.

## Follow-up: safe profile conflict handling

A native stack reproduced legacy INSERT RETURNING success and migrated INSERT RETURNING rejection with SQLSTATE 42501; the separate create/readback path passed in both. This is verified in the isolated stack, not attributed to the actual affected account without evidence.

The follow-up implements a bounded three-way compare-and-swap merge for client profile updates. Independent nested JSON fields merge against a fresh scoped read, with one version-checked retry; conflicting fields, array changes, missing rows, and authorization errors fail closed. Previously acknowledged intent is not written again. Newer in-session local edits are reconciled without replacing workout history or coach notes. New-client intents are attempted before unrelated profile updates, but a remaining unresolved error still blocks the global flush; full per-record isolation and durable cross-reload recovery are not implemented. Browser storage of assessment/client data must not be introduced silently on shared devices. Existing explicit export remains available; it is not an automatic restore mechanism. Multi-workout atomic batch and result RPC paths remain unchanged to preserve their tested contracts.

New unit tests cover merge semantics, bounded retries, missing rows, session changes, same-intent acknowledgement, and overlap. Native integration exercises two independent coach sessions with simultaneous disjoint and overlapping assessment changes in the migrated disposable stack. CI and production acceptance pending.

## Follow-up 2: isolated per-record persistence engine (checkpoint)

`src/cloud/recordSync.ts` replaces the single serial whole-roster flush with one
persistence engine that is durable-injection ready and record-isolated:

- every record (client create/update, workout insert/update/delete, client
  result save) is attempted independently; a failure is recorded against that
  record only and never blocks unrelated client creation, profile updates,
  assessments or workout results from another trainer;
- deterministic failures (40001/PT409, 42501, 23505, 23503) are held for
  explicit review — never auto-retried — while transient failures keep the
  existing bounded backoff (`syncRetry.ts` classification is reused, not
  duplicated);
- the only ordering constraint is the foreign key: a workout whose client
  create failed this round is deferred to the next round instead of failed;
- the atomic `save_coach_workout_batch` path is preserved on success, and on
  rejection the engine falls back to per-row version-checked writes so one
  stale or unauthorized row cannot hold unrelated workouts;
- idempotent client creation (exact scoped readback), the bounded three-way
  compare-and-swap rebase, the secure result RPC contract and authorization
  checks (`Own profile only`, `Existing own workouts only`) are unchanged;
- the atomic `save_coach_workout_batch` path is preserved: on success it is
  acknowledged as one operation, and on an ambiguous acknowledgement, a network
  failure or a deterministic rejection the whole batch stays pending and is
  retried as a batch. Per-row writes are never substituted for a possibly
  half-applied batch.

Covered by `src/cloud/__tests__/recordSync.test.ts` (isolation, held vs
retriable classification, deferral, batch fallback/acknowledgement, session
abort, idempotent create, deletion guards, pending-change accounting) and shared
row helpers in `src/cloud/rows.ts`.

Status: engine complete and unit-verified. `src/cloud/draftRecovery.ts`
(durable, account-scoped, size/age-bounded recovery of unsaved changes) is
prepared but **not yet wired**: the store still flushes through the previous
global-blocking path, so the live app behavior is unchanged by this checkpoint
and the existing e2e expectations remain valid. Wiring the engine into
`useClientsStore.ts` (held-record UI, restore/discard actions, draft write on
failed flush) is the next step and is deliberately deferred to a separate
change so this checkpoint can be reviewed and reverted on its own.

Client-count investigation: verified no roster-size cap exists in application
code — `readCloudRows` keyset-paginates the complete RLS-scoped roster without
a limit, and no quota, plan or invite-count guard restricts adding clients.
A server-side plan or instance-level limit remains unverifiable without
production access and stays a hypothesis, not a finding.
## Follow-up 3: store integration (checkpoint)

`useCloudClientsStore.ts` now persists through the `recordSync` engine instead of
its own serial whole-roster flush. The store's state model (current roster,
acknowledged-version maps, debounce timer, bounded retry, load/refresh paths)
is unchanged; only the write path moved.

- The global `blocked` flag is gone. Save failures are recorded per record:
  deterministic failures (40001/PT409, 42501, 23505, 23503) are held —
  `heldRecords` + `retryHeldRecord` in the store, surfaced as a review banner in
  `WorkspaceApp` with per-record "Retry this save" and Reload latest data —
  while transient failures keep the existing bounded backoff. An unrelated
  client creation, profile update or workout result still saves while another
  record is held. The workout builder's explicit Save now / Retry save action
  passes `includeHeld` so a deliberate user retry re-attempts held records (a
  held workout batch is retried as one batch); background timers and lifecycle
  handlers never do.
- A remote DELETE of a record with unsaved local edits now holds that record
  for review instead of blocking the whole workspace; the local work is kept.
- `heldRecords`/`retryHeldRecord` are added to `ClientsStore`; the local demo
  store returns empty defaults. Row shapes and pending-change accounting come
  from `src/cloud/rows.ts` (held records do not auto-retry, but any local
  difference still blocks a server snapshot from replacing local work).
- Atomic batches are preserved: the engine never falls back to individual
  workout writes after an ambiguous acknowledgement or network failure; the
  batch is retried as a batch with bounded backoff.
- `e2e/cloud-flow.cjs`: the stale-editor scenario now expects the review banner
  (not the full-screen block) and asserts conflict isolation — a new client
  saves while the stale workout edit is held, the held record stays visible,
  and server data is never overwritten.

`src/cloud/draftRecovery.ts` is now wired (follow-up 4 below). Client-count
restrictions: verified absent in application code; a server-side instance limit
remains a hypothesis.

## Follow-up 4: durable unsaved-change recovery (checkpoint)

Unsaved local work no longer lives only in React memory. While a session has
records the server has not acknowledged, the store keeps a bounded, versioned
snapshot of exactly those records in this browser, keyed by the signed-in
account's user id (`pf.cloud.pending.v1.<user id>`, via the prepared
`draftRecovery.ts`):

- written synchronously on every local change (so a tab closed before the
  debounced flush keeps the work), at the end of every flush round, and on
  hide/pagehide/offline; cleared automatically once everything in memory is
  confirmed saved;
- account-scoped and validated on read: version, owner id, age (14 days), size
  (about 1.5 MB) and entry shape are checked, and unavailable storage fails
  closed — saving continues in memory and the explicit download escape hatch
  stays available; never a token, password or session, and nothing is stored
  for a signed-out browser;
- never replayed automatically. On the next load for the account the store
  offers the draft once ("Unsaved changes kept from your last session") with
  explicit Restore and Discard actions;
- restore is planned by `src/cloud/draftRestore.ts` against the freshly loaded
  RLS-scoped roster and is fail-closed: a stored edit applies only when the
  server row still carries the exact version the draft was based on; a client
  the server never acknowledged is restored as a create (the engine's exact
  scoped readback keeps it idempotent, so it cannot duplicate); an
  acknowledged-but-absent row was deleted elsewhere and is never resurrected —
  for clients and for previously acknowledged workouts alike; a workout edit
  applies only when the server copy still belongs to the same client on the
  same date, so a workout moved elsewhere while this device was away is never
  re-applied blind; a workout insert applies only when its parent exists (or is
  restored in the same plan) and no other workout occupies that client and
  date; unreadable or mismatched entries are skipped, never guessed. Deletion
  intents are never captured — a draft only preserves unsaved content, it never
  removes records;
- restored entries re-enter the ordinary per-record persistence path
  (optimistic version checks, held-on-conflict review, atomic workout batch),
  so a server change between crash and restore fails closed into the existing
  review banner instead of overwriting anything;
- while a draft is awaiting the user's decision the stored file is never
  overwritten by new edits, so new in-session work cannot silently destroy
  recoverable work.

Regression coverage: `src/cloud/__tests__/draftRecovery.test.ts` (per-account
isolation, round trip, invalid/stale/oversized/malformed rejection, storage
fail-closed) and `src/cloud/__tests__/draftRestore.test.ts` (version-matched
edits, stale skips, create restore, deleted-record skip, duplicate-date and
missing-parent guards, unreadable entries, concurrency: another device's newer
version is never overwritten). `e2e/cloud-flow.cjs` adds an interrupted-session
scenario: an offline edit whose page closes before any save surfaces its draft
on the next load, persists only through the explicit restore, and a second
draft is discarded without any server write.