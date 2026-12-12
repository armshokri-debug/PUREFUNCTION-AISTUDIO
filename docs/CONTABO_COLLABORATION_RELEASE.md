# Contabo coach-collaboration release package

**Status: REVIEW ONLY / HOLD FOR OWNER APPROVAL.** Nothing in this document
authorizes a production write, deployment or account change. The package is
reproducible from the reviewed checkout and applies exactly one additive
migration to the deployed secure coach release.

| Item | Value |
| --- | --- |
| Production baseline (deployed source) | `1caac7bd1c1c729257be0e7d8140bae7856de2fb` |
| Candidate | PR #100 head, reviewed by its Recovery validation and isolated checks |
| Migration applied | `supabase/proposals/coach_collaboration.sql` only |
| Replayed migrations | none — Phase 1, private Realtime and trainer library are already deployed |
| Transaction | one `BEGIN ISOLATION LEVEL REPEATABLE READ … COMMIT`, stop-on-error |
| Rollback | frontend pointer first; optional `coach_collaboration_rollback.sql`; no row deletion |

## Build the package

```bash
REVIEWED_HEAD=<candidate 40-char sha> node scripts/migration/package-contabo-release.mjs --out /tmp/contabo-coach-collaboration-release
```

The packager renders twice and refuses to emit anything unless both renders are
byte-identical, then re-reads and re-hashes every file it wrote. Output:

```
sql/contabo-collaboration-release.sql   # single executable migration
sql/coach_collaboration_rollback.sql    # emergency database revert
docs/COACH_COLLABORATION.md
docs/CONTABO_COLLABORATION_RELEASE.md   # this runbook
docs/CONTABO_COACH_SCHEMA_COMPATIBILITY.md
RELEASE-MANIFEST.json                   # baseline, candidate, input and output hashes
SHA256SUMS                              # verify with: sha256sum -c SHA256SUMS
```

CI assembles and uploads the same package on every push to the collaboration
branch, so the artifact hashes can be compared with a locally built package.

## What the migration changes

1. `pf_list_client_coach_access` / `pf_set_client_coach_access`: Head-Coach-only,
   optimistic (`p_expected` → SQLSTATE 40001), single-organization enrollment
   matching the existing first-client rule, primary coach never grantable.
2. `pf_get_training_context` returns `canEdit` for the active assignment;
   `pf_save_training_context` and `pf_write_coach_note` keep pinned versions.
3. Note attribution: server-side `author_id`/`authored_at` plus a monotonic
   `revision`; `pf_write_coach_note` is the only write path.
4. `REVOKE INSERT, UPDATE, DELETE ON public.coach_notes_secure FROM authenticated, anon`
   closes the legacy direct-write bypass; reads and the SECURITY DEFINER note
   RPCs keep working.
5. Three private-Realtime triggers publish identifier-only signals
   (`{table, operation, client_id}`) on the per-user topic; the publication stays
   `{exercises, messages}`.

## Preflight (inside the transaction)

`contabo_collaboration_release_preflight.sql` holds the whole release if any of:

- PostgreSQL is not 17, or the secure coach release objects are missing
  (organizations, memberships, assignments, training context, trainer library,
  `private.pf_broadcast_client_change()`, `realtime` user-topic policy);
- collaboration objects already exist or `coach_notes_secure.revision` exists
  (single application — a replay stops here);
- the private Realtime publication is not exactly `{exercises, messages}`, or the
  four private triggers are missing;
- Head Coach authority is not exactly one verified allowlisted coach.

It then locks the touched tables and captures the preservation baseline
(client count, active assignments, notes, active memberships, owner count,
client ownership digest, assignment digest).

## Postflight (before COMMIT)

`contabo_collaboration_release_postflight.sql` aborts the transaction unless:

- the three RPCs exist, are SECURITY DEFINER with a pinned empty `search_path`,
  executable by `authenticated` and not by `anon`;
- `canEdit` and SQLSTATE 40001 version semantics are present in the functions;
- `authenticated`/`anon` cannot INSERT/UPDATE/DELETE notes while SELECT remains;
- `revision` is `NOT NULL` with the revision trigger installed;
- the three collaboration live triggers exist and the publication is unchanged;
- every baseline count and digest is unchanged, and Head Coach authority survives.

A failure rolls back schema, grants and triggers together — nothing is partially
applied.

## Operator sequence (after explicit approval)

1. **Freeze and receipt.** Record the deployed frontend release path and rollback
   pointer, the candidate SHA and the package `SHA256SUMS`.
2. **Encrypted backup verification.** Use the existing tooling, never a live
   database: `BACKUP_ENCRYPTION_KEY=… node scripts/backup/verify-and-decrypt.cjs <archive>.enc --manifest <manifest>.json`
   (checks archive and plaintext SHA-256 and required components, without
   connecting anywhere). Then rehearse restore on a disposable, network-isolated
   stack with `scripts/backup/isolated-restore-rehearsal.cjs` and compare
   application rows, Auth identities and Storage inventory. Record PASS/HOLD with
   archive/plaintext SHA, timestamps and operator only.
3. **Isolated migration rehearsal.** Apply the packaged SQL with
   `psql -X -v ON_ERROR_STOP=1` to a schema-faithful disposable copy, then run
   `supabase/qa/phase1/coach-collaboration.sql` (Head Coach grants, foreign-coach
   refusal, session-only results, note attribution and CAS, private signal
   routing and payload shape) and the rollback, asserting rows are preserved.
   CI performs this on PostgreSQL 17 (independent-coach-library) and natively
   through GoTrue/PostgREST/private Realtime (`isolated`).
4. **Stage the frontend, then activate atomically.** Build the candidate from the
   reviewed SHA with the existing public connection configuration; keep the
   current release directory untouched; switch the release pointer in one step
   and reload active sessions. The prior frontend stays on disk as the rollback
   target.
5. **Apply the SQL** as the approved database operator, stop-on-error, during the
   announced write freeze. Postflight must pass or the transaction rolls back.
6. **Verify.** Scoped reads for both coaches, unchanged client ownership and
   assignments, note write/retry/edit/delete through the RPC, direct note write
   refused, Head Coach grants and revocation, identifier-only private signals,
   and a fresh sign-in on desktop/mobile. Stop on any mismatch.

## Rollback

1. Repoint the frontend to the previously recorded release first and reload
   sessions. The additive SQL stays; the prior frontend works with it using
   legacy note paths only if step 2 is also applied.
2. If the database contract must be reverted, apply
   `sql/coach_collaboration_rollback.sql` with `ON_ERROR_STOP=1`. It drops only
   the new triggers and functions, restores the prior `notes scoped read`
   policy, restores the legacy direct-write grants the prior frontend needs, and
   restores the prior context functions. It deletes no rows: notes, revisions,
   assignments, contexts and workouts remain.
3. Never uninstall the populated trainer library and never restore a stale
   dataset over newer records as a routine rollback.

## Verified acceptance evidence

| Check | Where | Result |
| --- | --- | --- |
| Packaged SQL applies as delivered (preflight + migration + postflight) | `supabase/qa/phase1/trainer-program-library-acceptance.cjs` on PostgreSQL 17 | enforced assertions |
| Migration + rollback preserve every note, context, workout and assignment | same file | enforced assertions |
| Concurrent context and note edits: exactly one wins, the other gets 40001 | same file (two connections, `SET ROLE authenticated`) | enforced assertions |
| Head Coach permissions, foreign-coach refusal, session-coach limits, revocation | `supabase/qa/phase1/coach-collaboration.sql` | enforced assertions |
| Private Realtime routing, topic isolation and identifier-only payloads | `coach-collaboration.sql` + `scripts/acceptance/phase1-coach-stack.mjs` (native stack, packaged SQL) | enforced assertions |
| Direct note write refused after the upgrade | `coach-collaboration.sql` (INSERT raises 42501) | enforced assertion |
| Package reproducibility and hashes | `scripts/migration/contabo-release-package.test.mjs` + the validate workflow package step | unit test and artifact verification |

Still owner-side and unverifiable from this environment: the live Contabo schema
receipt, the production backup archive itself, host configuration (Nginx, Auth
signing, SMTP), and the real Head Coach identity. Those remain HOLD conditions,
not release evidence.
