# W03 shared-client access — investigation, fix and owner gates

Status: repository-level investigation and implementation merged to `main` through
PR #139 (merge commit `87f181d`). No production write, SQL execution, migration,
deployment, live email or DNS change was performed. Production evidence is still
blocked: this environment has no approved read-only Contabo connection or
credentials, so the live deployment commit, live catalog and the real
shared-client rows were not observed here. Nothing below claims otherwise.

## 1. Reported case and evidence boundary

The owner-reported case is a real client shared with a second coach who cannot see
the client in the roster. The incident records (active deployment SHA, live policy and
function definitions, assignment/membership rows, backup/restore receipt) are not in the
repository and were not queried. Reports and tests here use synthetic identities only.

What is verifiable in the repository:

- `clients` and `workouts` reads are RLS-scoped through `private.pf_can_read_client`
  (`supabase/proposals/coaching_intelligence_phase1.sql`). That helper accepts the
  client, the owning coach, an organization owner, an active `contributing` assignment
  and an active `delivering` assignment.
- `can_manage_client` requires `private.basic_is_coach()` (verified profile plus verified
  email in the coach allowlist) and an active `org_members` row in the client's
  organization, plus owner/contributing rights. A grant without active membership is
  therefore invisible even if an assignment row exists.
- The frontend has no local `coach_id` filter: `WorkspaceApp` builds the roster from
  `pf_roster_summaries` when available and falls back to direct RLS-scoped reads when the
  RPC is absent (`src/cloud/rosterReadModel.ts`, `src/cloud/useClientsStore.ts`).
- `pf_roster_summaries` and `pf_client_workouts` are SECURITY INVOKER, so they cannot
  widen RLS visibility.
- Existing SQL acceptance already covers contributor roster/history/workout writes,
  revocation and private-note isolation (`supabase/qa/phase1/shared-client-access.sql`).
- The W03 portable PGlite acceptance (`supabase/qa/tests/shared-client-roster-status.cjs`)
  covers the new joined-status proposal plus role-scoped client assessment rows and
  coach message rows; the browser journey covers the released UI paths.
- Existing browser and store regression tests cover shared roster synchronization
  (`src/cloud/__tests__/sharedRosterWorkflow.test.ts`).

## 2. Root-cause assessment

The repository alone cannot prove which production condition hid the client. The
observed code supports four candidate causes, in order of likelihood:

1. The production relationship is not active: no `coach_client_assignments` row with
   `revoked_at IS NULL` and role `contributing`/`delivering`, or the shared coach has no
   active `org_members` row for the client's organization, or the coach profile is not
   verified/allowlisted (`basic_is_coach()` false).
2. Production schema/helper drift from main: an older owner-only read policy or helper
   remains deployed, or one of the additive releases (`coaching_intelligence_phase1`,
   `coach_collaboration`, `shared_client_access`) is not installed.
3. The deployed Contabo frontend commit is not the reviewed main shared-client build.
4. Duplicate/invite state: a client with the same email already exists under another
   coach. `clients_basic_unique_email` rejects a second insert with `23505`; the old
   message did not explain the Shared access path, and `pf_joined_client_ids()` returned
   only primary-owned IDs. A shared client therefore displayed as Pending and offered
   “Send Invite”, although the invite Edge Function accepts only the owning coach and
   returns `403`.

No production data change is proposed merely from a guess. The exact read-only checks
needed to close the question are listed in §5.

## 3. Smallest safe fix implemented here

Frontend and regression changes:

- **Delivering coach result logging**: `src/cloud/recordSync.ts` sends result-only coach
  edits directly to `save_workout_results_secure` instead of first issuing a versioned
  direct `workouts` UPDATE that a delivering assignment cannot perform. Plan edits stay
  on the versioned workout update/atomic batch path. This keeps the server-derived
  result validation and attribution contract unchanged.
- **Duplicate client guidance**: `src/cloud/clientCreation.ts` and the held-record banner
  in `src/WorkspaceApp.tsx` explain, without exposing another client's name or email,
  that a duplicate email may belong to another coach and that the Head Coach can grant
  Shared access instead of creating a second client record.
- **Invite ownership guidance**: `src/cloud/email.ts` reports clearly that only the
  client's primary coach can send the invitation and that a shared coach can still work
  with the client from their roster.
- **Shared roster status SQL proposal**: `supabase/proposals/shared_client_roster_status.sql`
  replaces only `public.pf_joined_client_ids()` so it reports joined status for clients
  the verified coach can already read under RLS (own client or active
  `pf_can_deliver_for_client` assignment), not only primary-owned clients. It is a
  single-transaction function replacement with a predecessor guard, postflight checks
  and exact grants, plus `shared_client_roster_status_rollback.sql`. No RLS policy, table,
  row, Auth object or Edge Function is changed; affected rows: none.
- **Regression coverage**: a synthetic browser journey (`e2e/shared-client.cjs`) runs in
  Chromium and WebKit across phone/tablet/desktop widths. It grants contributing and
  delivering assignments through the Head Coach UI, verifies the shared roster, updates
  an existing shared workout and creates a new planned workout as the contributing coach,
  assigns a ready trainer program as fresh planned workouts, verifies restricted result
  logging by the delivering coach, keeps the primary private note hidden from the
  contributing coach, verifies the shared assessment/message scope for contributing and
  delivering roles, denies an unrelated coach client/workout/note/message access, revokes
  access and checks the duplicate-email guidance. The mock mirrors the role-aware RLS
  contract and private-note boundary; it is not a real database proof.
- A PGlite SQL acceptance test (`supabase/qa/tests/shared-client-roster-status.cjs`)
  runs in the portable PostgreSQL gate and checks the predecessor behavior, shared
  joined status, role-scoped client assessment rows and coach message rows, revocation,
  unrelated role isolation, replay refusal and exact rollback of the new SQL proposal.
  The existing private-note acceptance remains in `supabase/qa/phase1/shared-client-access.sql`.

## 4. Architecture and security boundaries

- Access remains explicit and server-enforced through `coach_client_assignments` and
  `org_members`; no broad `authenticated` policy is introduced.
- Primary owner keeps ownership and delete rights; contributing can read/update plans
  and shared notes; delivering can read and record results through the restricted RPC;
  unrelated coaches see no client, workout or note rows.
- Private notes remain protected by the prepared `supabase/proposals/shared_client_access.sql`
  package (restrictive `notes private boundary`, guarded RPC, identifier-only private
  Realtime). Its documented contract hides private notes from contributing coaches and
  keeps them visible to the primary coach, organization owner and delivering assignment.
  If the owner requires hidden private notes from delivering coaches as well, that is a
  separate policy decision and SQL change, not silently changed here.
- Assessments are stored in `clients.data.assessments` and inherit the scoped client-row
  read policy (`private.pf_can_read_client(text)`): the primary coach, organization owner,
  contributing assignment and delivering assignment can read the shared client's
  assessment row; unrelated coaches see none. Hiding assessments from a shared role
  would be a separate schema/RLS decision.
- Messages use `public.coach_messages` with the existing `can_manage_client(client_id)`
  or client-self read policy: primary/owner/contributing coaches can read and write the
  shared thread, a delivering assignment has no coach message thread under existing RLS,
  and unrelated coaches/clients see no other thread. This is the existing contract;
  widening or hiding message threads for a shared role is a separate policy decision.
- The Head Coach/organization-owner role stays explicit in `org_members`; it is not
  inferred from browser metadata.

## 5. Owner-run production evidence and rollout gates

These are read-only checks for a future approved window; they were not executed here.
Record only anonymized identifiers, hashes and booleans in public receipts.

1. Signed host inventory: run `python3 scripts/release/contabo-readonly-inventory.py`
   from the trusted Mac checkout and record the live commit, active release pointer and
   manifest SHA-256; compare with the reviewed SHA.
2. Read-only catalog checks on a disposable/approved connection:
   - `to_regclass('public.coach_client_assignments')`, `public.clients.coach_id`,
     `public.org_members`, `coach_notes_secure`, `client_training_context`;
   - existence and `prosecdef`/search-path of `private.pf_can_read_client(text)`,
     `private.can_manage_client(text)`, `private.pf_can_deliver_for_client(text)` and
     `public.pf_joined_client_ids()`;
   - `pg_policies` on `clients`, `workouts`, `coach_notes_secure` (confirm
     `clients scoped read` and `workouts scoped read` use `pf_can_read_client`; confirm
     `notes private boundary` is installed or report its absence).
3. Parameterised, read-only row check for the shared client (by account email, no
   client content in the output): client exists once, `coach_id` target primary,
   organization id present; an active `coach_client_assignments` row exists for the
   shared coach with role `contributing` or `delivering` and `revoked_at IS NULL`; an
   active `org_members` row exists in the client organization; the coach profile role is
   `coach`, Auth email is confirmed and the email is in `private.coach_allowlist`.
4. Confirm the live DB contract order before applying anything: both
   `supabase/proposals/shared_client_access.sql` (private-note boundary) and
   `supabase/proposals/shared_client_roster_status.sql` (joined shared roster status) are
   owner-approved production SQL steps; neither is applied by the merged W03 change or authorized
   by this document. The new roster proposal requires
   `private.pf_can_deliver_for_client(text)` and the existing `pf_joined_client_ids()`.
   Apply SQL only in a separately approved window after fresh encrypted backup and
   isolated restore rehearsal. The frontend can ship independently; the new SQL
   proposal is backward compatible with the previous frontend.
5. Live acceptance after separate frontend deployment (and any approved SQL):
   the shared coach sees the client in the roster, opens the workspace, creates a new
   workout and assigns a workout/program, has results recorded through the restricted
   path as delivering, sees the role-appropriate private notes/assessments/messages
   contract above (and no unrelated clients or private notes beyond that contract), and
   loses access after revocation. Record only PASS/HOLD and anonymized identifiers.
6. Current evidence blocker: this environment has no approved read-only Contabo
   connection or credentials, so steps 1–3 and 5 remain owner-gated. Live deployment
   commit, active release pointer, deployed SQL/function/policy catalog, the real
   assignment/membership rows and backup/restore/email receipts are not verified here.
   Do not mark live coach acceptance PASS from synthetic browser or PGlite evidence.

## 6. Rollback

- Frontend: restore the previous Contabo release pointer; existing data and SQL remain
  compatible. No local storage schema was changed by the W03 work.
- SQL proposal: `psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/shared_client_roster_status_rollback.sql`
  restores the prior owner-only `pf_joined_client_ids()` body and grants; no rows move.
- The earlier `shared_client_access_rollback.sql` remains available only with separate
  owner/security approval.
- Never delete or rewrite client, workout, note or assignment rows as a rollback step.
