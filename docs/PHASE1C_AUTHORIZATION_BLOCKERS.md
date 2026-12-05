# Phase 1C: the authorization boundary and its exact blocker

Status: **the remaining boundary cannot be closed from this repository, and the blocker is a missing piece of evidence, not missing effort.** Closing it blind would be unsafe, so it is not done.

## Requirement 1: what the authorised read-only evidence actually contains

Verified by reading and searching the files:

- `supabase/qa/migrations/20261122_rls_missing_public_policies.sql` is a **QA copy of read-only Production policy metadata**. It is the one real piece of live evidence in the repository, and it proves three things:
  1. the live helper is `private.can_manage_client(client_id)` — a per-client authority helper that does **not** exist in the original baseline, and that many live policies already call;
  2. notes, messages, food entries, feedback, favourite meals, referrals, posture and credit redemptions are already **scoped per client** (`private.can_manage_client(...)` or `private.my_client_id()`), with their table grants;
  3. `private.has_profile()` is defined there without a role filter, which differs from the coach_team_management proposal.
- That copy does **not** contain `clients read|insert|update|delete` or `workouts read|insert|update|delete`, and it contains no storage-bucket or realtime publication definition.
- `supabase/migrations/` holds the **original baseline** only, which predates PRs #33, #36, #47, #48, #70, #71 and #79.
- `supabase/proposals/` holds **unapplied** proposals; several replace the same policies, so none records what is live.
- `supabase/recovered_migrations/` holds three applied files, none of which touches `clients` or `workouts`.
- `supabase/schema-reference-2026-11-13.json` is **metadata only** (no `policyname`, no `policies`, no policy text).
- The authorised export path, `.github/workflows/pf-actual-schema-docker.yml`, has never produced a committed artifact, and running it needs the production database URL, which this work must not use.

**The blocker, now exact:** the live text of **six policies** — `clients read|insert|update|delete` and `workouts read|update` — plus the bucket policies and the realtime publication, is in no committed artifact. Everything else the QA copy reveals is already per-client. Replacing those six blind would either lock a coach out of their own records or change nothing, so Phase 1b stays out of the proposal.

**Also discovered:** the live helper name is `private.can_manage_client`, not the baseline `private.is_coach`. Phase 1b must reuse that live helper (and the QA copy's grant pattern) rather than inventing a second, parallel authority helper beside it.

**What unblocks it, with no new secret and no data exposure:** run `pf-actual-schema-docker.yml` once on `main`, download its schema-only dump artifact from the run page (DDL only; the workflow refuses rows), commit it under `supabase/schema-evidence/`, and only then generate Phase 1b from that file. Nothing in the current branch can substitute for it.

## What the same blocker stops

| Requirement | State | Why it cannot be completed from here |
| --- | --- | --- |
| 2. Replace legacy coach-wide permissions | Not done | the live policy text is unknown (above) |
| 3. Table access under authenticated identities | Done for the new tables only | the existing tables' policies are unchanged, and the fixture reproduces the documented baseline, not the live one |
| 4. Storage and Realtime isolation | Not done | bucket policies and the realtime publication were changed by #33, #70, #71 and #73; their live forms are not in the repository |
| 5. Assessment, goal, program and trainer activity history | Partly done | clients, workouts and secure notes are audited; assessments and goals need their live column shape and triggers |
| 6. Invitation, creation, deactivation, sharing, concurrency, attribution | Done in the isolated acceptance | invitation email delivery itself is unverified, as the README records |
| 7. Migration, rollback, reapplication on a production-compatible schema | Done on the documented baseline | "production-compatible" needs the exported schema above |
| 8. Automated adversarial read/write/subscription/escalation tests | Done for reads, writes, escalation, attribution, audit tamper and versions on the isolated schema | subscriptions need a live realtime publication; storage needs a bucket policy |
| 9. Full regression suite | Done | `validate` and the browser suites pass on this head |

## What is verified on this branch (unchanged by this document)

- Isolated PostgreSQL 17 acceptance: migration, table-level authorization under authenticated synthetic identities, attribution, audit (including deletions), versions and `PT409`, deactivation taking effect on the next request, owner report, guidelines, rollback with both client records kept, and reapplication — all green (job 145586976810).
- `validate` 5m 54s (job 145586976519) with the 21 organization tests, both builds, the responsive crawl and the browser suites; Cloudflare Pages green.
- Eight real defects found by these tests and fixed.

Nothing here is deployed, merged, or applied to Production, Supabase or Contabo; no private record was read and no credential was used.
