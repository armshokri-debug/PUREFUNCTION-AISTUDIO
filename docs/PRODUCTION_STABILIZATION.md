# Pure Function production stabilization

## Checkpoint and consolidation

The production checkpoint is `60aa9dd373ac07b32d214f6f7477c5917a94b477`. The public entry script carries its release marker. The audit snapshot of `main` was `bb94d7e9e12c5a2cb88ca58b99af384f79ff5f81`. It is an ancestor of production, with 49 commits on the production side and zero on the main side. This draft targets main from the deployed tree. Review app and database history before considering a merge. A Git merge conveys source history only. Production schema and deploy authorization are separate.

23 open PR heads and 129 remote branches were checked. Seven branches were ancestors of production and 122 had commits outside its ancestry. These counts classify Git history, not patch equivalence or merge readiness.

| PRs | Disposition |
| --- | --- |
| #95, #98, #100, #101, #102 | Heads are contained in the deployed checkpoint. Preserve the PRs as evidence and do not replay their changes. |
| #99 | Five commits outside deployed history. Earlier consolidation ported five persistence commits. Review by patch and behavior before any selective reuse. |
| #96, #97, #89, #91 | Separate commercial and trainer stacks. Retain their schema and tenant decisions for dedicated review. |
| #93, #94, #84, #85, #90 | Separate appearance, exercise, platform or CRM work. Keep it out of stabilization. |
| #92, #52, #50, #49, #48, #47, #29, #5 | Separate security, QA or backup history. Preserve the branches and verify each proposed contract independently. |

## Public production observations

HTTPS certificate verification succeeded. The root, app manifest, service worker and referenced entry script returned HTTP 200. Unauthenticated requests to Auth health and PostgREST returned HTTP 401, which proves the public route reached an authentication boundary. Auth settings and a PostgREST zero-row query also returned HTTP 200 with the published anonymous key. The live service-worker SHA-256 matched the checkpoint file byte for byte. These checks do not establish privileged API or database health. The live entry SHA-256 was `b3eaa90a812c51fe6f4a4128c8255fc2aedf85935be0d4cba32f3b211cf6675a`.

The previous motion review measured the closed trainer calendar at 1,072 descendant elements before and 1 after, with 11 mock API requests in both runs. Those measurements used synthetic data. Two duplicate public image pairs accounted for 3,951,440 bytes in that build. Preserve their addresses until stored media URLs are inventoried. This cycle does not change application code, motion, assets, Supabase policy or schema.

Nginx worker state, effective cache or proxy configuration, private Supabase health, resource load, slow queries, monitoring delivery, current backup recovery and application logs require authorized server-side observation. An HTTP status or disposable rehearsal cannot attest to those properties.

## Reusable operator

`scripts/release/release-chain.py` uses the existing journaled frontend lifecycle and a stable frontend pointer. The owner provisions an Ed25519 public key in the trusted store as `signing.pub`. Keep the private signing key outside the host and GitHub. Each signed manifest contains the full source commit, the SHA-256 of its signed predecessor's canonical manifest, and exact byte sizes and SHA-256 hashes for frontend files. Production ancestry is established by a one-time owner-approved bootstrap using the already active frontend and verified receipt. Bootstrap, activation and requested rollback each require a separate Ed25519 owner signature. The signing input has exactly two LF-terminated lines. The first line is `pure-function-release-approval-v1`. The second is the exact `--approve` value. Pass the detached signature with `--approval-signature`. The bootstrap approval value is `BOOTSTRAP <release-manifest-sha>`.

Build with the approved environment and run `pack --source <dist> --packet <new-dir> --commit <full-sha> --parent <active-manifest-sha> --key <offline-private-key>`. Use `--store <root> missing <packet>` on the host once its manifest and signature are present. This emits only missing object paths. For an SSH transfer, preserve partial uploads in the intake and use rsync's existing `--partial-dir=.partial --files-from=<missing-list>` with the approved host key. Every imported completed object is independently rehashed. Objects survive a failed preparation and their bytes need not be resent. A release webroot is independently checked and uses one predecessor generation of hashed assets for in-flight browser sessions. Immutable version and rollback trees are retained. The stable Nginx configuration needs an assets-only fallback rooted at the store’s `retained/` directory. That append-only fallback receives signed assets only during approved bootstrap or activation and keeps newer lazy chunks available after rollback. Never route HTML, service workers, API paths or backups through the fallback.

Run `prepare <packet>` to restore and verify through the host policy and produce a seal digest. The terminal authorization string is `ACTIVATE <release-manifest-sha> <seal-sha>`. A fresh backup invalidates an older seal. A new preparation can reseal after rehearsal and retains the earlier seal. Return to the predecessor using `rollback <release-manifest-sha> --approve 'ROLLBACK <release-manifest-sha> <seal-sha>'`. The automatic rollback path first verifies the known predecessor. After an interrupted process, only a pending journal can enter `recover <release-manifest-sha>`. The Contabo supervisor uses a single systemd unit per trusted store and checks the pending journal in `ExecStopPost`. It retains the original signed approval and failure records. The operator refuses concurrent writers, pending predecessor transitions and duplicate activations.

### Production boundary

CI exercises the synthetic policy with isolated TLS Nginx. The Contabo adapter calls the verified V5 backup, restore, readiness and cutover components. Install the reviewed artifact in a root-owned directory with root-owned files. The trusted store's root-owned executable `policy` must exec the installed adapter with its arguments and inherited lock descriptor. The protected `contabo-policy.json` pins `legacyCommit`, `legacySeal`, `legacyLock` and `activeConfigSha256`. Use the existing V5 `cutover.lock`. The config digest must come from the independently reviewed stable-root Nginx configuration. Nonzero exit blocks progress.

- `bootstrap` verifies the live commit, existing activation journal and seal, and effective frontend bytes.
- `backup` verifies the latest encrypted backup and returns a digest bound to that archive.
- `rehearse` runs the approved disposable DB and Storage restore, tests the isolated candidate and rollback webroots, and returns the evidence digest.
- `health` compares live HTTPS HTML, entry JS, service worker and manifest against the selected root, checks authenticated API readiness through an authorized read-only probe, and verifies the database contract. It should fail on wrong or stale bytes.

The prior Contabo implementation remains the rollback reference. Host acceptance can run before any enrollment, adoption, stable root switch or Nginx reload. It verifies the exact existing journal, exercises a fresh encrypted backup restore in disposable isolation and runs the unprivileged Nginx rehearsals. Use the `contabo-host-acceptance` artifact from this PR's validation run and stage its verified contents under the root-owned `/run/pf-contabo-acceptance` directory. The command below pins the deployed commit and its independently recorded legacy seal. The expected result is `ACCEPTED_WITHOUT_ACTIVATION`.

```sh
sudo /bin/sh -ec 'cd /run/pf-contabo-acceptance; sha256sum -c SHA256SUMS; exec /usr/bin/python3 -I ./contabo-chain-policy.py accept "$1" "$2"' sh 60aa9dd373ac07b32d214f6f7477c5917a94b477 f136cbb1d1a2369da4ff5f31c0568cbfa29360335c169ef7369857d310532fc2
```

Key enrollment, adoption, the stable root switch and live Nginx improvements require separate owner approval. For enrollment, compare the Ed25519 public key SHA-256 of its DER encoding out of band. With that approval use `contabo-chain-operator.py --store <root> enroll <public-pem> --approve 'ENROLL <fingerprint>'`. Enrollment accepts public material only and refuses rotation. Use this supervisor's `activate` and `rollback` commands with the existing detached owner signature. The private Nginx performance fixture checks gzip and `Vary`, short-lived HTML, service worker and manifest caching, long-lived fingerprints, inherited headers and separation from API traffic. Production Nginx configuration and owner keys are outside the acceptance command.

For server-side retrieval, GitHub Actions artifacts support an Actions-read credential and issue a short-lived download redirect. Provision a least-privilege credential on the host only after approval, sanitize redirects and logs, and verify the independently signed manifest before using any object. A full GitHub ZIP can be used as a fallback, while a separately approved object endpoint or SSH delta intake offers digest-level transfer reuse. See [GitHub artifact downloads](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact).

## Rehearsal scope

The new suite exercises three successive successful activations, a partial transfer, an automatic rollback after a health failure, a killed-process state requiring recovery, requested rollback, concurrent writer refusal, activation replay refusal, signature tampering and backup resealing. The delta fixture sends 17 of 10,031 object bytes. A separate production-mode build comparison with synthetic configuration reused 25 of 30 distinct content objects and saved 16,640,669 of 17,984,341 object bytes for a change to the embedded commit stamp. The Nginx mode serves the actual pointer over local, certificate-verified HTTPS at each health boundary. The DB/Storage backup evidence in this suite is synthetic. No production SSH credentials, settings or active databases are used.

## Permanent Contabo operator

The production checkpoint and legacy seal for first adoption are pinned in
`contabo-chain-install.py`. The owner authorized infrastructure setup with the
active release retained. The previous host receipt was
`ACCEPTED_WITHOUT_ACTIVATION`. The installation receipt is
`RELEASE_INFRASTRUCTURE_READY`; a CI run and the earlier host receipt do not
replace it.

Download `PF-Contabo-Release-Setup.command` from the reviewed CI artifact.
On the Mac, run it with Bash and keep the trusted Contabo SSH identity and
pinned Ed25519 host key in the existing SSH directory. The Mac requires Python
3.11+, OpenSSL 3, and its standard SSH and rsync tools. The script creates the
passphrase-encrypted Ed25519 private key in
`~/.pure-function-release/owner-ed25519.pem` with mode 0600. Decrypting and
signing occur on the Mac. Back up the encrypted file separately and retain the
passphrase. Only the public key, manifests and detached signatures travel over
SSH. Existing owner keys are reused. Losing the matching key requires an
explicit recovery or rotation process.

The operator reads the live inventory and legacy activation receipt under
the existing release lock. The Mac signs the inventory and a separate
bootstrap authorization. The server copies verified bytes from the active
webroot into the signed store, so genesis transfers zero frontend files.
The preserved Nginx config is rendered into a stable live-root version,
with an asset-only retained fallback and short entrypoint caching. The
existing trusted Nginx helper tests the config, performs a graceful worker
reload and checks the actual frontend, API and read-only database boundaries.
Missing or ambiguous config structure stops adoption. A systemd worker and
persistent health timer recover pending adoption or release journals under
the same locks. The timer is local and records sanitized status in
`journalctl -u pf-release-health.service`. A failed periodic check leaves
the selected version in place unless a pending transaction needs recovery.
No production migration is part of either operation.

For a future reviewed production build, the single command is:

```sh
bash ~/Downloads/PF-Contabo-Release-Setup.command release /absolute/path/to/dist FULL_REVIEWED_GIT_SHA
```

Use `prepare` in place of `release` to stop at the signed seal. The Mac checks
the server's object inventory, sends only missing or corrupt objects and
retries interrupted rsync transfers against the same content-addressed
intake. The server verifies every completed object before preparing. The
owner must type `ACTIVATE` after reviewing the reported release and seal.
Recovery only restores an independently signed predecessor. A deliberate
rollback uses `rollback RELEASE_MANIFEST_SHA SEAL_SHA` and passes a distinct
signed authorization. Backups, current config, release manifests, original
webroot and all transaction journals remain available.

## Coach feedback increment

The Goals and Limitations editor keeps the existing versioned training-context
RPC. Text fields are additive to its JSON payload. Legacy goal time frames,
movement tags, and limitation types are retained for unchanged entries.
The original database byte budget still applies. Offline drafts are stored per
signed-in account, client and editor and can be reviewed after reopening.

The client chat reads its trainer label through `pf_my_trainer_first_name()`.
The proposal `supabase/proposals/client_trainer_first_name.sql` returns only the
first name of the verified trainer assigned to the signed-in client. A missing
name, old email handle, or missing RPC leaves the generic Coach label. The
SQL is additive, writes no existing records and needs owner approval before
application. The frontend is compatible with the current database, so the
installed signed chain can prepare and seal its frontend-only increment.
Owner approval for the database proposal and for production activation is
tracked separately.

## Phase 1 athlete analytics

Coach Progression, athlete Progress and Workout History share a read-only
analytics view over the client's already-loaded workout rows. A scheduled
workout is one calendar row with exercises. Copied sessions in that row do
not invent independent completion statuses. Explicit session completion and
completed sets are counted separately. A same-day open workout is upcoming
for adherence and dated status is reported independently from recorded sets.

Volume sums completed weighted rep sets using the stored kg convention.
The dashboard excludes timed values from rep-based metrics, separates
left/right durations, and estimates 1RM only from observed 1–10 rep sets.
The existing logging flow can store a prescription the athlete accepted
when completing a set. Historical rows do not distinguish accepted defaults
from individually entered values. Analytics uses whatever was persisted as
a completed result and never fills in blank results. Current/previous
comparisons use matching elapsed calendar days. No fatigue is inferred.

Use the existing signed frontend prepare flow for the exact reviewed
candidate. No SQL or changes to roles, persistence, or private data access
are part of this phase.
