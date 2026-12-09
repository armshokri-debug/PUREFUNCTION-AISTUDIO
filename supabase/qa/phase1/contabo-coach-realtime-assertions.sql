-- Synthetic fixture only. Verify the producer audience separately from topic RLS.
UPDATE public.workouts SET data=jsonb_set(data,'{title}','"Scoped update"') WHERE id='wo-a-1';
INSERT INTO public.referrals(id,referrer_client_id) VALUES('synthetic-referral','client-a');
DO $$
DECLARE audience text[];
BEGIN
  SELECT array_agg(topic ORDER BY topic) INTO audience FROM realtime.messages
    WHERE payload->>'table'='workouts' AND payload->>'client_id'='client-a';
  IF audience IS DISTINCT FROM ARRAY[
    'user:00000000-0000-4000-8000-000000000001',
    'user:00000000-0000-4000-8000-000000000002',
    'user:00000000-0000-4000-8000-000000000004'
  ] THEN RAISE EXCEPTION 'Unexpected Realtime audience'; END IF;
  IF (SELECT array_agg(topic ORDER BY topic) FROM realtime.messages WHERE payload->>'table'='referrals')
       IS DISTINCT FROM audience THEN RAISE EXCEPTION 'Referral signal does not follow the referrer'; END IF;
  IF EXISTS (SELECT FROM realtime.messages WHERE payload - ARRAY['table','operation','client_id'] <> '{}'::jsonb)
    THEN RAISE EXCEPTION 'Realtime signal carries row content'; END IF;
END $$;
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000003',false);
SELECT set_config('realtime.topic','user:00000000-0000-4000-8000-000000000002',false);
DO $$
BEGIN
  IF EXISTS (SELECT FROM realtime.messages) THEN RAISE EXCEPTION 'Foreign topic exposed'; END IF;
  BEGIN
    INSERT INTO realtime.messages VALUES ('user:00000000-0000-4000-8000-000000000002','broadcast','change','{}');
    RAISE EXCEPTION 'A browser wrote to a reserved topic';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
UPDATE public.org_members SET deactivated_at=now() WHERE user_id='00000000-0000-4000-8000-000000000002';
DELETE FROM realtime.messages;
UPDATE public.workouts SET data=jsonb_set(data,'{title}','"After revocation"') WHERE id='wo-a-1';
DO $$
BEGIN
  IF EXISTS (SELECT FROM realtime.messages WHERE topic='user:00000000-0000-4000-8000-000000000002')
    THEN RAISE EXCEPTION 'Revoked membership still receives signals'; END IF;
END $$;
UPDATE public.org_members SET deactivated_at=NULL WHERE user_id='00000000-0000-4000-8000-000000000002';
