# Trainer Program Library acceptance

The feature branch starts at Phase 4 integration checkpoint `6c4ececfa607167021619dd9526fbfcebc19058e`. Follow the Phase 4 acceptance and approval process before a release.

- Apply the additive `supabase/proposals/trainer_program_library.sql` after the Phase 1 coaching intelligence and coach acceptance proposals in isolated verification. The frontend keeps the prior library when the new RPC is unavailable. The migration assigns immutable numbers to existing templates without replacing their contents, IDs or ownership. Missing creator names display as Unassigned Designer.
- Private drafts and edits are owner-scoped. Ready programs are discoverable by authenticated trainers in the same active organization. Client context and note access retain the existing client authorization boundary. Authenticated identity and database timestamps provide attribution.
- Assignment recomputes the dates and requires confirmation of the exact preview and any occupied dates to retain. A saved program revision and client context revision guard against stale plans. One transaction writes the independent workouts and retry receipt. A fixed week means seven days. Calendar months end at the corresponding day, clamped to the last valid day, with the end date excluded.
- The trainer reviews deterministic limitation matches and suggestions. Suggestions do not modify prescriptions. Future AI request types are local interfaces with no provider, network call or credentials.
- CI exercises the additive proposal on a populated disposable PostgreSQL fixture and the workflow in a Chromium browser with a synthetic API. Live rollout and production acceptance require separate approval.
