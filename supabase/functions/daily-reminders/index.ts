// Morning email to each client who has a workout today (coach's time zone).
// Called by pg_cron with the x-cron-secret header (verify_jwt = false).
// Skips: no account yet, workout already done, reminders turned off for the client,
// and duplicate rows/runs for the same client on the same date.
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';
import { APP_URL, sendEmail } from '../_shared/email.ts';
import { transactionalAppUrl } from '../_shared/app-url.ts';
import { handleDailyReminders } from './handler.ts';
import { readReminderRows } from './read-rows.ts';

Deno.serve(async (req) => {
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false }
  });

  return handleDailyReminders(req, {
    appUrl: transactionalAppUrl(APP_URL, Deno.env.get('SUPABASE_URL')),
    coachTimezone: Deno.env.get('COACH_TIMEZONE'),
    remindersEnabled: Deno.env.get('DAILY_REMINDERS_ENABLED'),
    sendEmail,
    verifyCronSecret: async (secret) => {
      // secret is kept in Vault (see migration daily_reminders_cron)
      const { data, error } = await admin.rpc('cron_secret_ok', { s: secret });
      return { ok: data === true, error };
    },
    getWorkoutsForDate: async (date) => {
      return readReminderRows<{id:string;client_id:string;data:any}>((after,limit,count)=>{
        const q=admin.from('workouts').select('id,client_id,data',count?{count:'exact'}:{}).eq('date',date).order('id').limit(limit);
        return after===null?q:q.gt('id',after);
      });
    },
    getJoinedClientIds: async () => {
      return readReminderRows<{id:string;client_id:string|null}>((after,limit,count)=>{
        const q=admin.from('profiles').select('id,client_id',count?{count:'exact'}:{}).eq('role','client').order('id').limit(limit);
        return after===null?q:q.gt('id',after);
      });
    },
    getClientById: async (clientId) => {
      const { data, error } = await admin.from('clients').select('email, data').eq('id', clientId).maybeSingle();
      return { data, error };
    }
  });
});
