# Contabo shared-client stabilization (review only)

Baseline: signed active release ca83b59dec12e8477d6e161144ec3f45d9330617.
The owner-provided read-only authorization catalog matched the signed release.
The live catalog already provides contributing read/write access, delivering
read/result access, owner-only workout deletion, and server-derived attribution.
Do not replay the old Supabase Cloud proposal or widen workout policies.
The observed catalog does not establish the reported roster incident's cause.

The prior note SELECT policy includes contributing coaches for private notes.
The versioned note RPC permits those same actors to mutate hidden notes;
the broadcast audience also receives private-note invalidations. This candidate
adds a restrictive read policy and checks both the old and proposed note scope
in the existing versioned RPC. Private-note access for primary/organization
owner and delivering assignments is retained as before; delivering is read-only.
Contributing trainers can create/edit shared notes but cannot create private
notes or convert a shared note into a private note. Shared means visible to
the athlete as before; the UI never automatically shares on the user's behalf.
The signed-off rollback restores prior definitions exactly, including the known
privacy defect; execution requires separate owner/security approval.

Acceptance: independent disposable PostgreSQL release chain reconstructs existing
schema and verifies the exact predecessor body fingerprints; tests real admin
grant, roster/history, private-note leak before and denial after, cross-org,
workout plan/result/attribution, immediate revocation, replay/rollback refusal,
catalog/ACL byte-exact restoration and unchanged stored rows. It is not a fresh
full Contabo schema dump. No production connection is used. CircleCI runs the
same portable PGlite scripts as GitHub, not a replacement for the real PostgreSQL,
browser, and signed release gates.

PR #108 monitoring files already match main byte-for-byte; main includes the
later recovery readback and preservation logic. Validate the current main-based
candidate, rather than restoring older code. PR #109's old Cloud-schema proposal
is superseded by this review; do not merge it.

Owner gate: all required GitHub checks for the exact final commit, CircleCI
development gates, then independent review and signed release package using
the existing chain with fresh encrypted backup, separate prepare/SQL/activation,
and rollback rehearsal. No production SQL, merge, DNS change or deployment is
authorized by this document. The original reported collaboration incident still
requires live coach acceptance after owner-approved release.
