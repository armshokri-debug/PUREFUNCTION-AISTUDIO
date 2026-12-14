# Auth hardening decisions — 2026-12-14

Phase 0 (P0-4) requires the leaked-password-protection and MFA decisions to be
recorded explicitly, with dates, instead of living only in the security-advisor
findings. This file is that record. It documents accepted risk; it does not
close either item.

## Multi-factor authentication: not enabled (accepted risk, dated)

Evidence: `docs/P0_INFRASTRUCTURE_2026-11-29.md` records "No MFA"; no TOTP
enrollment exists in the Supabase Auth configuration as of 2026-12-14.

Decision: accepted risk for the current operational phase. Compensating
controls in place and verified: coach access requires a database profile plus
membership in the private coach allowlist (`coachAccess.ts`), a verified email,
immutable client ownership, and row-level security on every client-owned table.
A stolen password alone does not grant coach access to a non-allowlisted
account.

Owner action when accepted: enable TOTP enrollment in the Supabase Auth
dashboard for coach accounts. Recommended slot: Phase 3 (commercial layer),
when account lifecycle and seat management change anyway — doing it earlier
duplicates an onboarding flow that Phase 3 will reshape. Review date: at the
start of Phase 3.

## Leaked-password protection: not enabled (accepted risk, dated)

Evidence: same advisor finding as above; the Supabase Auth
"leaked password protection" toggle is off as of 2026-12-14.

Decision: enable it at the next owner maintenance window. It checks new
passwords against known-breach corpuses at signup and password change; the only
cost is occasional signup friction for users with breached passwords, which is
desirable. Unlike MFA it is a single toggle with no flow redesign, so there is
no reason to defer it to a product phase.

## Unused dependency: `@google/genai` (removal specified, not executed here)

`package.json` declares `@google/genai` and the lockfile pins it (2.32.0, with
an install script and a transitive tree of `google-auth-library`, `p-retry`,
`protobufjs`, `ws`). Nothing under `src/` imports it — verified 2026-12-14 — so
it is dead weight in every install and ships no product value.

Removal is one command plus a commit, because the transitive closure in
`package-lock.json` must be recomputed by npm rather than hand-edited:

```bash
npm uninstall @google/genai && git commit -am "Remove unused @google/genai dependency"
```

It was not executed inside this change because this workspace has no shell to
regenerate the lockfile safely; hand-removing the closure risks breaking
`npm ci` for every later change. CI will verify the removal the same way it
verifies every dependency change.
