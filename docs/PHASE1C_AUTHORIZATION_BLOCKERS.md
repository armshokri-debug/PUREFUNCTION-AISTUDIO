# Phase 1C: the authorization boundary and its exact blocker

Status: **the remaining boundary cannot be closed from this repository, and the blocker is a missing piece of evidence, not missing effort.** Closing it blind would be unsafe, so it is not done.

## Requirement 1: recover the exact live schema, policies, grants and RPCs

What exists, verified in the repository:

- `supabase/migrations/` holds the *original* baseline only (clients/workouts policies named `clients read`, `clients insert`, `clients update`, `clients delete`, `workouts read|insert|update|delete`), and it predates PRs #33, #36, #47, #48, #70, #71 and #79, which all changed policies, functions or grants after it.
- `supabase/proposals/` holds *unapplied* proposals; several replace the same policies, so none of them is a record of what is live.
- `supabase/recovered_migrations/` holds three applied files, none of which touches `clients` or `workouts` policies.
- `supabase/schema-reference-2026-11-13.json` is **metadata only**: a search of it for `policyname`, `policies`, `clients read` and `workouts read` returns nothing. It cannot supply a policy definition.
- The one authorised read-only path is `.github/workflows/pf-actual-schema-docker.yml`, which exports schema-only DDL from `secrets.SUPABASE_DB_URL`, asserts the production hostname, restores it into loopback Docker and requires no rows. It has **never produced a committed artifact**, and running it here needs the production database URL, which is a private credential this work must not use.

**The blocker, precisely:** no committed artifact contains the current text of the `clients` and `workouts` policies, their helper functions, their grants or the workout read RPCs. Replacing a policy whose live definition is unknown can only be written by guessing, and a guess that is too narrow locks a coach out of their own records while a guess that is too wide changes nothing. Both are unacceptable in production, so Phase 1B's narrowing stays out of the proposal by design.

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
