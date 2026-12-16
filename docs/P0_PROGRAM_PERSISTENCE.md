# P0 program persistence — verified root cause and fix

**Status: review candidate. No production SQL applied, no merge, no activation.**

## Reported symptom

Coaches could not save even a minimal new program. The browser showed
"Could not save the program. Review the schedule and permissions."

## Verified root cause

`public.pf_save_trainer_program` in
[`supabase/proposals/trainer_program_library.sql`](../supabase/proposals/trainer_program_library.sql)
guards with:

```sql
IF NOT coalesce(private.basic_is_coach(),false)
   OR private.pf_org_of_user(auth.uid()) IS NULL THEN
  RAISE EXCEPTION 'Authorized trainer required' USING ERRCODE='42501';
END IF;
```

`private.pf_org_of_user` reads `public.org_members`. On a live installation an
`org_members` row is created for a coach by exactly two paths:

1. `private.pf_set_client_organization()` — the first-client trigger
   (`coaching_intelligence_phase1.sql`), which enrols the creating coach; and
2. `pf_set_client_coach_access()` — the Head Coach's Coach-access grant
   (`coach_collaboration.sql`), which enrols on a single-organization install.

A verified, allowlisted trainer who has not yet created a client and has not
been granted access to one therefore has **no** membership. Listing the library
still works — `pf_list_trainer_programs()` shows a trainer their own rows
through `pf_program_visible`, which short-circuits on `p_owner = auth.uid()` and
does not require an organization — so the library looked healthy while every
save was refused with SQLSTATE `42501`. The browser mapped any non-`40001`
failure to one generic sentence, which is why a permission refusal read as a
schedule problem.

Reproduced in [`supabase/qa/tests/trainer-program-save.cjs`](../supabase/qa/tests/trainer-program-save.cjs)
against the deployed definition, then verified against the fix in the same
fixture.

## Fix

[`supabase/proposals/trainer_program_membership.sql`](../supabase/proposals/trainer_program_membership.sql)
replaces that one guard. When the caller is a coach with no membership it enrols
them first, under the rule the codebase already uses for first-client enrolment
and for Coach access — **exactly one organization**, caller's profile role
`coach`, and the caller's **verified** email on `private.coach_allowlist` — and
only then re-checks the membership before continuing. Everything else in the
function is unchanged: payload validation, revision handling, ownership
predicate and the identity trigger all behave exactly as before.

Deliberately not changed: any policy, grant, table, visibility rule or the
`org_members` primary key. A second organization, a client account, an
unverified email or an unlisted coach still fails closed and enrols nobody.

## Verification

| Case | Expected | Where |
| --- | --- | --- |
| Deployed definition, eligible trainer without membership | `42501`, nothing written, nobody enrolled | reproduction block |
| Fixed definition, same trainer | revision 1, exactly one `trainer` membership in the single organization | PGlite gate |
| Second save with revision 1 | revision 2 | PGlite gate |
| Stale revision reuse | `40001`, no write | PGlite gate |
| Head Coach saving independently | revision 1, own program | PGlite gate |
| Empty category, offset outside duration, mismatched id, `ready` with no days | `22023`, nothing written | PGlite gate |
| Ownership reassignment through the identity trigger | `42501` | PGlite gate |
| Client account, unverified coach, unlisted coach | `42501`, never enrolled | PGlite gate |
| Two organizations, verified allowlisted trainer | `42501`, never enrolled | PGlite gate |
| Browser diagnostics | permission, validation and stale-revision refusals are distinguished and the draft is kept | `src/lib/__tests__/trainerProgramSave.test.ts` |

## Release

Additive and reversible: one `CREATE OR REPLACE FUNCTION` plus its grants in one
transaction, with a preflight that refuses an unrecognized schema. Apply after
the collaboration release, in the approved SQL window:

```bash
psql -X -v ON_ERROR_STOP=1 -f supabase/proposals/trainer_program_membership.sql
```

Rollback restores the previous body byte for byte
([`trainer_program_membership_rollback.sql`](../supabase/proposals/trainer_program_membership_rollback.sql)).
Memberships created by the fix are **retained** on rollback — removing them
would strand a trainer's own saved programs. No application row is touched by
either direction, so the encrypted backup receipt and the restore rehearsal in
[the release procedure](CONTABO_RELEASE_PROCEDURE.md) remain the operative
guarantees.

The frontend change is diagnostics only and ships with the next signed frontend
release; it is compatible with the current database.
