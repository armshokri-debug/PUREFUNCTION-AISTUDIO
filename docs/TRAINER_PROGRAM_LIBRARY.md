# Trainer Program Library acceptance

The feature branch starts at Phase 4 integration checkpoint `6c4ececfa607167021619dd9526fbfcebc19058e`. Follow the Phase 4 acceptance and approval process before a release.

- Apply the additive `supabase/proposals/trainer_program_library.sql` after the Phase 1 coaching intelligence and coach acceptance proposals in isolated verification. The frontend keeps the prior library when the new RPC is unavailable. The migration assigns immutable numbers to existing templates without replacing their contents, IDs or ownership. Missing creator names display as Unassigned Designer.
- Private drafts and edits are owner-scoped. Ready programs are discoverable by authenticated trainers in the same active organization. Client context and note access retain the existing client authorization boundary. Authenticated identity and database timestamps provide attribution.
- Assignment recomputes the dates and requires confirmation of the exact preview and any occupied dates to retain. A saved program revision and client context revision guard against stale plans. One transaction writes the independent workouts and retry receipt. A fixed week means seven days. Calendar months end at the corresponding day, clamped to the last valid day, with the end date excluded.
- The trainer reviews deterministic limitation matches and suggestions. Suggestions do not modify prescriptions. Future AI request types are local interfaces with no provider, network call or credentials.
- CI exercises the additive proposal on a populated disposable PostgreSQL fixture and the workflow in a Chromium browser with a synthetic API. Live rollout and production acceptance require separate approval.

## Assignment assistant

The assistant resolves supported English instructions against the signed-in coach's ready programs and active client roster. Training days, frequency, ambiguous identities, occupied dates and coaching findings are reviewed before an explicit final confirmation. The server uses the existing transactional assignment RPC, preview, revision and conflict checks.

Dictation checks for an installed on-device English language pack and keeps the transcript editable. Other browsers use the same typed request field. Mic audio, transcript, identities, goals, limitations, dates and workout history stay outside the provider interface. The optional on-device provider receives only week-day frequency and duration signals, can return advisory weekdays only, and has a strict schema, cancellation and timeout. No provider or external call ships with this feature.

Explainable review suggestions use exercise catalog tags and the client's own recent completed sets before the planned start. Logged pain and a higher first planned load may prompt review. Suggestions never modify workouts.
