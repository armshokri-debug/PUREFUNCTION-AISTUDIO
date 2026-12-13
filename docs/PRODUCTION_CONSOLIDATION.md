# Production consolidation

The integration target is `16ebf116a37290a68889267c1a88f8b75de00cb6`, the reported and pinned Contabo checkpoint. This branch is a review candidate. The integration uses only the five application commits unique to PR #99. No schema proposal, auth provisioner, product redesign, or production workflow was replayed.

## All open pull requests

The comparison uses each PR's declared GitHub base and head. An ancestor is already present in the pinned checkpoint. A separate review item has not been closed or merged.

| PR | Base and head | Integration decision |
| --- | --- | --- |
| #100 | `baseline/contabo-1caac7b` → `feat/coach-collaboration` | Exact production head |
| #99 | `release/coach-program-library` → `fix/coach-reliability-video-audit` | Port five persistence commits; superseded by this branch |
| #98 | `feat/phase1-coach-acceptance` → `release/coach-program-library` | Ancestor of production; no replay |
| #97 | `release/phase4-integration` → `feat/trainer-program-library` | Stacked on #96; trainer work overlaps #98 and production |
| #96 | `main` → `release/phase4-integration` | Commercial and operational changes; separately review remaining tenant surfaces |
| #95 | `main` → `feat/phase1-coach-acceptance` | Ancestor of production; no replay |
| #94 | `feat/premium-anatomy` → `feat/photo-anatomy` | Depends on #93; conflicts with approved schematic design |
| #93 | `main` → `feat/premium-anatomy` | Experimental assessment design; exclude |
| #92 | `main` → `security/credential-boundary-2026-12` | Separate production credential/export controls; requires owner review |
| #91 | `main` → `release/2026-12` | Commercial release overlaps #89 and #96; do not replay SQL |
| #90 | `main` → `feat/crm-lead-management` | Independent CRM feature; outside this release |
| #89 | `main` → `feat/coaching-intelligence-20261205` | Phase 1 overlaps #95/#98; review schema coverage before any consolidation |
| #85 | `main` → `feat/white-label-foundation` | Older independent deployment foundation; conflicts with current Contabo lifecycle |
| #84 | `main` → `feat/custom-exercise-form` | Older exercise work overlaps deployed library; separate coach acceptance |
| #52 | `main` → `qa/hosted-api-budget-smoke-20261128` | Hosted QA-specific smoke; keep off production release |
| #50 | `main` → `safety/cloud-sync-retry-20261128` | Overlaps record sync and bounded retries; retain current per-record path |
| #49 | `main` → `safety/api-budget-hardening-20261128` | Service budget change; requires independent service acceptance |
| #48 | `main` → `safety/rls-performance-20261128` | Potentially competing RLS version; isolate and verify against current schema |
| #47 | `main` → `safety/deletion-recovery-hardening-20261128` | Overlaps client deletion and metadata; independent acceptance required |
| #29 | `main` → `qa/referral-rpc-parity-20261122` | QA referral permissions only; do not promote to production wholesale |
| #5 | `main` → `qa/first-verified-drive-backup` | Operational backup evidence; newer releases already have separate recovery gates |

## Recovery contract

The production record-sync engine remains the only writer. Restoring a draft requires explicit action after an RLS-scoped load, uses the acknowledged version for edits and rejects duplicate occupied workout slots. Unsaved writes continue to use per-record isolation and the existing atomic batch for grouped workouts. New edits can be stored while a previous draft awaits review. Overlapping and skipped drafts are quarantined in bounded account-keyed storage. An explicit export includes review entries for clients present in the active roster. Browser storage limits, concurrent tabs editing the same local draft, and eviction are remaining constraints. Database CAS still blocks stale writes.

## Release and monitoring

`scripts/release/frontend-plan.mjs` makes a versioned, deterministic file inventory and rejects schema-changing candidates. The reviewed V5 tool is archived by byte identity as an operational and rollback reference, tied to the older collaboration rollout. Its SQL must not be replayed against the pinned checkpoint. A candidate-specific Contabo activation wrapper and isolated restore rehearsal with its final frontend artifacts are release gates. Production activation and rollback require owner approval. The existing monitor uses a bounded machine-code allowlist, session generations and explicit endpoint configuration. Keep it dark until the operator approves and validates the endpoint. Drafts, identifiers, credentials and workout contents do not belong in monitoring.

## SFP

Reviewed the SFP catalog, including project persistence, authorization, backup primitives and release workflow. The SFP separation of review evidence, versioned artifacts and promotion is reused in the frontend plan. Pure Function retains its existing server-scoped roster, Supabase compare-and-set, atomic batch and deployment journals. No generic persistence adapter was installed because it does not replace these application-specific contracts.

## Acceptance and milestone

CI runs baseline application regression, PostgreSQL 17 proposal acceptance and native isolated Supabase checks. Review the exact draft head and its Actions results. Complete a candidate-specific Contabo rehearsal, verify browser behavior with synthetic coach and client accounts, and obtain owner approval before any production change.

### Offline artifact staging gate

`scripts/release/frontend-stage.mjs` validates the exact expected plan digest, candidate, baseline, empty migration list and retained database rollback contract. It copies only inventoried and hash-checked regular files into a unique private scratch directory, rechecks the staged tree, and removes only its own scratch on failure. The CI consolidation job runs the self-test and exercises staging against its actual review build. This is not a production build, release authorization, live cutover or Contabo rehearsal. The plan digest must come from independently reviewed evidence; computing it from an untrusted plan does not establish provenance. Real production build configuration, trusted-host operator, fresh rehearsal and explicit approval remain required. Do not execute archived V5 SQL.

### Browser journal isolation

Each document holds a Web Lock for a random account-scoped journal. It clears only its own snapshot. A fresh document adopts abandoned journals under their exclusive locks, copies before deleting, and quarantines divergent same-record versions instead of choosing one silently. A storage/quota error retains the originals and shows an explicit pending-work download action. Server sync is independent of the draft lock. Unsupported browsers fail closed for local recovery and warn when unsaved changes cannot be retained; online saving is unchanged. The legacy shared key is adopted only if the stored bytes still match; a tab running an old release cannot be synchronized by the new lock protocol. Close or refresh old-version tabs after an approved cutover. The protocol is application isolation, not encryption against scripts or device users with origin storage access. CI includes journal ownership, abandoned adoption, divergent versions, quota failure and account boundaries plus browser recovery. No production change.

The journal ownership contract now awaits completion of the lock-manager request during explicit close. Account-wide serialized adoption prevents two simultaneous fresh documents from splitting abandoned conflicting records across their scans. Browser document destruction still releases its native locks; no application database write relies on these locks. A regression test models asynchronous release and concurrent adoption.

### Frontend-only transition package

The transition assembler now binds both the reviewed plan and a separately verified baseline manifest by SHA-256, checks both source trees, and produces private candidate and rollback scratch roots. Both roots retain the other version's non-conflicting hashed assets so already-open tabs are not stranded during a switch or rollback; each keeps its own HTML, service worker, manifest and icons. Any shared asset with different bytes, unknown path or mismatched digest aborts without editing either source. The review receipt explicitly carries zero migrations. CI self-tests these contracts and separately builds the pinned baseline and reviewed candidate with mock cloud configuration, tests their transition, and publishes only review inventories. These are not production artifacts. A trusted Contabo operator must derive the actual baseline manifest from the protected activated release, build with the approved public connection configuration, rehearse the real Nginx/TLS/host lifecycle and authorize any live cutover. No production config, SQL, accounts or live webroot is changed by the assembler.

### Isolated frontend transaction lifecycle

The new Python transaction core journals PREPARED, SWITCHING, VERIFYING, ACTIVATED and rollback states with atomic durable writes bound to the review transition receipt. The isolated adapter exercises real Nginx and TLS on a random loopback port, verifies all served artifact hashes and worker-generation drainage, rehearses explicit rollback, automatic rollback before/after switching and verification, abrupt subprocess exit and subsequent journal recovery, replay refusal, and unknown-config hold without mutation. The GitHub workflow invokes this on the mock cloud review transition; no production adapter, SQL or external connection is present. This does not certify the actual Contabo configuration, backup, Auth/REST/Realtime or a protected production operator. The core assumes an exclusive writer lock supplied by a future trusted host adapter. A fresh private rehearsal and explicit owner approval remain mandatory.

### Protected Contabo baseline inspection

`python3 scripts/release/contabo-baseline.py --inspect --reference scripts/release/verified/contabo-collaboration-v5.sh` is an inspection-only operator entry point. It requires the already trusted host and root access, the existing shared cutover lock, exact archived V5 bytes, protected activation/preflight receipts, pinned active config and exact current frontend (including retained assets). It reuses V5's established HTTPS/API/boundary checks and read-only database contract predicate, and verifies a fresh encrypted backup manifest. It emits only a sanitized checkpoint/digests and does not change application state, create a release, replay SQL or authorize activation. The existing lock is opened without creation. The archived V5 CLI is never invoked. Its CI self-test checks the pinned reference and manifest logic; actual host evidence still requires the operator. Do not treat this inspection as a candidate-specific restore rehearsal or promotion authorization.

### Candidate-specific private host preparation

`contabo-prepare.py` combines the protected V5 baseline attestation (holding the shared lock throughout), the independently reviewed production build and digest-bound plan, the bidirectional frontend transition assembler, real host Nginx renderer sandbox, and authenticated fresh backup restoration to the existing V5 network-none PostgreSQL scratch container. It checks all archived row counts, deployed collaboration catalog, note grant restrictions, private publication, data fingerprints before/after inspection, and restores Storage into disposable resources. The protected candidate-specific stage is published only after those checks, with zero migrations and a durable preparation receipt. It never switches live Nginx, replays SQL or alters accounts. It requires a trusted reviewed checkout and an independently approved production build/plan, not CI mock credentials. It does not yet execute the actual candidate Nginx lifecycle on the host or validate private Realtime over its actual websocket; those remain release holds. CI self-tests binding and receipt logic; the private host mode is not exercised by public CI. A stage is never activation authorization.

### Host candidate lifecycle rehearsal

The host preparation now runs the exact staged candidate and rollback artifact lifecycle through a non-root Nginx subprocess. The root wrapper creates a unique /var/tmp area, copies only public frontend bytes into root-owned read-only files, validates their SHA-256, clears inherited environment variables and runs as the nonprivileged nobody account without supplementary groups. No database or backup material enters this test. The existing CI rehearsal exercises the same privilege-drop wrapper on synthetic cloud builds. Before publishing a preparation receipt, the still-held shared lock guards a final protected baseline check. Actual candidate lifecycle success is required rather than deferred. Native production Auth/REST health and catalog/backup checks remain separate; this test does not create a real production private-Realtime session or perform live activation. The production cutover adapter and explicit authorization remain required.

### Protected frontend-only cutover adapter (draft)

`contabo-cutover.py` seals a fresh, exact preparation by its independently reviewed SHA-256, verifies the live baseline and rehearsed backup again, and publishes two root-owned immutable non-live webroots. It renders exactly one existing Nginx root directive; any ambiguous config or changed receipt holds. The seal digest binds the candidate, preparation, three config variants and zero-migration contract. Activation and explicit rollback require exact candidate + seal-bound approval, and are launched in a fixed per-candidate systemd unit with a pending-journal-only ExecStopPost recovery hook. A shared lock, durable transaction journal, worker-generation drainage without forced worker termination, existing HTTPS/API readiness and read-only database contract protect the transition. Recovery does not require the preparation to remain fresh and refuses unknown configs. The original deployed webroot remains untouched. CI exercises pure contracts and the isolated transaction core; the actual protected host adapter, systemd handoff and private WebSocket acceptance must be validated on Contabo before owner-authorized live activation. No live command was executed by CI or by authoring this draft. Install the exact reviewed operator in a root-owned protected directory before any host mode; never run it from a mutable user checkout as root.

### Immutable operator delivery

The operator packager reads only an exact reviewed Git commit, confirms the checkout tree and zero migration diff, and emits a deterministic allowlisted archive with an internal manifest binding the full candidate and tree, byte counts and SHA-256 for each operator file. CI publishes `consolidation-contabo-operator-review` only after the isolated lifecycle checks. This is the operator, not a production frontend build or activation authorization. The independently reviewed archive SHA-256 and exact candidate are required by the verifier. On the trusted host, run the independently reviewed verifier with isolated Python; `--install` creates only `/opt/purefunction/operators/<candidate>` with protected root-owned files, refuses unexpected content and never overwrites a different installation. The installed cutover helper has no automatic activation path from package installation. Do not execute a verifier from an unverified archive as root; compare its reviewed source first. A production-configured build and host preparation/seal with exact digests, real host acceptance, and owner approval remain required.

### Operator installation acceptance

The operator packager now rejects non-regular Git source modes, refuses writable installed files, checks exact installed bytes and tests the actual root installer in a disposable directory. CI verifies repeat installation, tampered-file refusal without overwrite, and symlink refusal. It also hashes the separately delivered verifier. Preparation, baseline inspection and cutover suppress bytecode generation to avoid mutating the sealed operator installation. Verify both delivered hashes against independently reviewed CI evidence before root execution; never infer trust solely from the included checksum file. This is installation acceptance, not live deployment or actual host acceptance.

### Resumable operator preparation and failure evidence

After independently verifying and installing the exact candidate operator and reviewing the production-configured build and plan, run one preparation command on the trusted host.

```sh
sudo /usr/bin/python3 -I -u "/opt/purefunction/operators/$CANDIDATE/contabo-cutover.py" --prepare-and-seal --candidate "$CANDIDATE" --plan "$REVIEWED_PLAN" --plan-sha256 "$REVIEWED_PLAN_SHA256" --build-dir "$REVIEWED_BUILD"
```

The command stops at `SEALED_NOT_ACTIVATED`. It reuses a fresh protected preparation for the exact plan and verifies the current baseline evidence and backup under the shared lock. At publication it opens and hashes both actual Nginx trees as an unprivileged account with no supplementary groups. A retained mode-0700 transition becomes traversable only after both trees match the reviewed bytes and the original baseline is still live. A pending journal for another candidate blocks sealing and activation. Reconcile it with the operator and seal that originally created it, under separate authorization for any live recovery. Keep its journal and webroot as evidence.

A failed switch, failed automatic rollback, explicit rollback failure and later recovery each have their own durable sanitized failure record bound to the candidate seal. Status reports recent codes, and the original switch error survives a failed rollback. Pending recovery still follows the existing journal. CI exercises the actual filesystem publisher under mode 0077, denies repair for an unverified baseline or changed assets, and tests a failed switch plus failed rollback and eventual recovery on isolated Nginx. The protected Contabo run, old journal reconciliation if required, and authenticated production compatibility remain acceptance gates. Never reuse operator bytes or plans across different candidate SHAs.
