# P0 Head Coach program oversight — review candidate

Coach report: Head Coach cannot see trainers designing programs for their clients. Source confirms saved drafts were owner-private even for the organization owner, read-only library details only showed titles/counts, and the client calendar selector was hidden inside the collapsed calendar. These are source-confirmed gaps, not a confirmed live incident trace.

Proposed scope: active organization owner may read saved drafts of active coaches in that organization with creator attribution. Existing ready visibility, edit ownership, assignment-ready check, workout/client RLS, notes, storage and other organization boundaries unchanged. Unsaved device-local journals remain private and cannot be remotely recovered. The visible client selector and refresh button use existing scoped reads. Verify both templates and assigned client calendars during live acceptance.

Review-only SQL and exact predecessor rollback guard RPC source. No data changes; do not replay earlier migrations. Validate live function identity, ACL, current release, actual role/membership and a fresh encrypted backup before separately approved signed release. No production SQL, deployment, DNS or email changes. No new dependencies.

Acceptance: all GitHub CI and CircleCI, real PostgreSQL fixture (head/creator/ordinary trainer/foreign owner/athlete/anon/inactive; draft cannot be assigned or edited by Head Coach; rollback preserves rows), browser saved draft prescription/read-only actions and refresh. Actual Head Coach verifies trainer library and assigned client calendar after trainer confirms server save. Retain active release until owner approves merge and signed activation separately.
