-- Rollback of Phase 1 secure live delivery: every private topic, trigger and
-- grant added for it is removed, so a recovery run returns to the contained
-- state of the main proposal. Run it before coaching_intelligence_phase1_rollback.sql.
BEGIN;

DROP TRIGGER IF EXISTS clients_live ON public.clients;
DROP TRIGGER IF EXISTS workouts_live ON public.workouts;
DROP TRIGGER IF EXISTS coach_messages_live ON public.coach_messages;
DROP TRIGGER IF EXISTS referrals_live ON public.referrals;
DROP FUNCTION IF EXISTS private.pf_broadcast_client_change();

DROP POLICY IF EXISTS "phase1 client topic read" ON realtime.messages;
DROP POLICY IF EXISTS "phase1 client topic write" ON realtime.messages;

COMMIT;
