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
