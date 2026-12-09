# Trainer program library acceptance

The implemented feature and its release package for the deployed coach application are described in
[the independent coach release](COACH_RELEASE_2026-12.md). This page records what the code guarantees.

## Program library

- `public.pf_list_trainer_programs()` returns one object per visible template with **top-level** `data`,
  `number`, `revision`, `ownerId`, `designer` and `editable`; only `id` and `days` are merged into `data`.
  `supabase/qa/coach/coach-program-library.sql` asserts that row shape.
- Numbers are immutable and assigned by the database; `revision` advances on every write, including a
  write through the deployed `pf_update_program_template` editor, so a stale library save is refused with
  `40001` instead of overwriting a newer program.
- A draft is visible only to its author. A ready program is visible to every verified coach of this
  single-team application, and only its owner can edit it.
- Designer names come from the Auth display name. An email address or a UUID is never shown; when no real
  name exists the client shows `Unassigned Designer` and the note shows `Name unavailable`.

## Assignment

`pf_assign_trainer_program` recomputes the schedule from the same inputs the trainer previewed and
requires the exact date list. It refuses a stale program revision, a changed client context version, any
occupied date the preview did not list, and a duration that would cut a workout off. One transaction
writes independent workouts for that client and a retry receipt keyed by `(actor, request id)`; repeating
the same request returns the same receipt and writes nothing.

Each scheduled workout carries `programSource` (program, number, revision, creator, assigner, names) that
survives later client edits and is shown above the workout title. A client's edit never changes the source
program.

## Client planning context

Goals and movement/exercise/equipment limitations are versioned per client. A coach who can manage the
client may write them; the client may read their own. Assignment requires the version the trainer
reviewed, so a context change between preview and confirmation stops the write.

## Notes

Attribution is written by the database trigger from the signed-in identity and `statement_timestamp()`;
a value supplied by the browser is ignored. A client may add a shared note about their own training and
cannot write for another client. Private coach notes stay invisible to clients.

## Assignment assistant

Supported English is parsed locally: program (name or `PF-024`, including spoken digits), client, start
date (`today`, `tomorrow`, `next Monday`, `2027-03-01`, `in two weeks`), training days, weekly frequency
and a duration in fixed weeks or calendar months. Anything ambiguous — several matches, alternatives,
negation, an invalid or out-of-range value — becomes an explicit choice instead of a guess.

Dictation is offered only where the browser exposes local recognition (`SpeechRecognition.available` with
`processLocally` and a secure context). It keeps the transcript editable and performs no write. Every
other browser keeps the same typed request field.

Warnings are deterministic: a recorded limitation that matches an exercise, its movement tag or its
equipment, an untagged goal, logged pain in the most recent completed session, and a first planned load
above the best of the last two completed sessions. They never change a prescription, and confirmation is
blocked until the trainer records that they were reviewed.

## Verification

CI applies the proposal twice on a disposable Supabase stack, runs the acceptance assertions, withdraws the
feature, proves every program, number, revision, goal, limitation, note, receipt and workout survived, then
re-applies it on the same data. The browser suites cover the library, the assignment preview, the
assistant, the dictation fallback and the responsive layouts.
