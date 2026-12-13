import { useEffect, useState } from 'react';
import { useSession } from './Session';
import { subscribeWorkspaceChanges } from './liveSync';
import { supabase } from './supabase';

export function trainerFirstName(profileName: unknown): string | undefined {
  if (typeof profileName !== 'string') return;
  const name = profileName.trim();
  if (/[@\p{Cc}]/u.test(name) || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name)) return;
  return name.split(/\s+/u, 1)[0] || undefined;
}

export function useClientTrainerFirstName(clientId: string) {
  const { profile } = useSession();
  const actor = profile?.role === 'client' && profile.clientId === clientId ? profile.id : undefined;
  const [result, setResult] = useState<{ actor: string; clientId: string; name?: string }>();
  useEffect(() => {
    if (!supabase || !actor) return;
    const client = supabase;
    let active = true;
    let request = 0;
    const load = () => {
      const revision = ++request;
      void (async () => {
        const { data, error } = await client.rpc('pf_my_trainer_first_name', {}, { get: true });
        if (active && revision === request) setResult({ actor, clientId, name: error ? undefined : trainerFirstName(data) });
      })().catch(() => {
        if (active && revision === request) setResult({ actor, clientId });
      });
    };
    const unsubscribe = subscribeWorkspaceChanges(actor, change => {
      if (change.clientId === clientId && (change.table === 'clients' || change.table === 'coach_client_assignments')) {
        setResult(undefined);
        load();
      }
    });
    load();
    window.addEventListener('focus', load);
    return () => {
      active = false;
      unsubscribe();
      window.removeEventListener('focus', load);
    };
  }, [actor, clientId]);
  return result && result.actor === actor && result.clientId === clientId ? result.name : undefined;
}
