# PF App follow-up: review and release gates

This draft contains proposed source changes, not a production release. No real client records or schema are changed by this branch.

## Workout copying
- Explicit additive week copy preserves planned destination blocks and IDs; logged/completed days are refused. Existing skip-occupied option remains.
- Single-workout posting supports preview, client/date selection, replace or append, edited prescriptions, independent IDs and origin labels.
- The existing one-workout-row-per-day schema represents a second workout as a separately labeled section, not a separately completable workout record. A true separate record requires schema/API design and migration approval.
- Undo checks the exact current posted snapshot and refuses if someone has edited or logged the workout since posting.
- Validate with synthetic clients: vacant dates, occupied planned dates, partial results, concurrency, replace/Undo, add/Undo, repeated copy, source changes after copying and current persistence roundtrip.

## Program building
- Draft/published filters, draft progress, resume saved programs, add/duplicate/delete weeks (weeks-duration programs), choose an empty day, move/duplicate/delete workouts, exercise reorder with drag or keyboard-accessible buttons, explicit save draft/publish.
- Local journal autosaves edits on the current browser; it is not a cloud autosave. Explicit Save as draft persists to the account. Browser-storage errors keep the editor open; invalid free-form numeric edits are not committed.
- Existing programs use ready/published backend state; no already-posted client prescriptions are updated by these editor actions.
- Test leave/recover, reload, revision conflicts, reordering supersets, publishing validation, and independence from previously assigned workouts. Do not treat a local journal as a server backup.

## New client shared access
- SQL proposal is review-only and requires approved isolated restore, migration QA, release procedure and owner approval.
- Initially no default coaches; only Head Coach can choose active verified organization trainers. No blanket grants, no cross-organization sharing, no access for pending or archived accounts, no change to existing clients. Normal primary assignment is preserved. Default settings are changed using expected previous selection.
- On isolated restored database, use synthetic users: owner, four eligible trainers, pending/unverified coach, previously deactivated coach, separate organization's coach, client role. Set only approved trainers and create synthetic client as owner and trainer. Verify assignments, owner access, each eligible coach's full authorized training view and edits, excluded accounts cannot read, no non-training financial permissions expand, existing clients untouched, clearing defaults affects only new clients, deactivated staff don't receive future assignments. Verify rejection on stale settings and unauthorized setter. Review locking/trigger sequence with current deployed schema before release.
- After approved deployment, Head Coach selects the four authorized trainers and verifies by signing in with a separate trainer account. Do not select technical, developer, or test accounts by default.
