import { useEffect, useRef, useState } from 'react';
import { useSession } from '../../cloud/Session';
import { supabase } from '../../cloud/supabase';

type Access = 'primary' | 'contributing' | 'delivering' | null;
type CoachAccess = { id: string; label: string; role: Access };
const control = 'min-h-[44px] rounded-lg border border-gray-200 px-3';

export function ClientCoachAccess({ clientId }: { clientId: string }) {
  const { profile } = useSession();
  return <ScopedCoachAccess key={JSON.stringify([profile?.id, clientId])} clientId={clientId} />;
}

function ScopedCoachAccess({ clientId }: { clientId: string }) {
  const [open, setOpen] = useState(false);
  const [coaches, setCoaches] = useState<CoachAccess[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const inFlight = useRef(false);
  const pendingVerification = useRef<{ id: string; role: Access } | undefined>(undefined);
  const refresh = () => {
    setCoaches(undefined);
    setReload(value => value + 1);
  };
  useEffect(() => {
    if (!open || !supabase) return;
    let active = true;
    void Promise.resolve(supabase.rpc('pf_list_client_coach_access', { p_client: clientId })).then(({ data, error }) => {
      if (!active) return;
      if (error || !Array.isArray(data) || !data.every(row => row && typeof row.id === 'string' &&
          typeof row.label === 'string' && [null, 'primary', 'contributing', 'delivering'].includes(row.role)) ||
          new Set(data.map(row => row.id)).size !== data.length) {
        setCoaches(undefined);
        setNotice('Could not load coach access. Refresh before making changes.');
        return;
      }
      const rows = data as CoachAccess[];
      setCoaches(rows);
      const expected = pendingVerification.current;
      pendingVerification.current = undefined;
      if (expected) setNotice(rows.some(row => row.id === expected.id && row.role === expected.role)
        ? 'Coach access updated.' : 'Access changed again or could not be confirmed. Review the latest permissions.');
    }).catch(() => {
      if (active) {
        setCoaches(undefined);
        setNotice('Could not load coach access. Refresh before making changes.');
      }
    });
    return () => { active = false; };
  }, [clientId, open, reload]);

  const changeAccess = async (coach: CoachAccess, role: Access) => {
    if (!supabase || inFlight.current || !coaches || !coaches.includes(coach) || coach.role === 'primary' || role === 'primary') return;
    if (role === null && !window.confirm('Remove shared access for ' + coach.label + '?')) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    try {
      const { error } = await supabase.rpc('pf_set_client_coach_access', {
        p_client: clientId, p_coach: coach.id, p_role: role, p_expected: coach.role,
      });
      if (error) {
        setNotice(error.code === '40001' ? 'Another admin changed access. Refresh before trying again.' : 'Could not change coach access.');
        return;
      }
      pendingVerification.current = { id: coach.id, role };
      setNotice('Confirming coach access…');
    } catch { setNotice('Could not confirm coach access. Review the latest permissions.'); }
    finally {
      inFlight.current = false;
      refresh();
      setBusy(false);
    }
  };

  return <div className="min-w-0 text-sm">
    <button type="button" className={control} aria-expanded={open} disabled={busy} onClick={() => {
      if (!open) { setCoaches(undefined); setNotice(''); }
      setOpen(!open);
    }}>Shared access</button>
    {open && <div className="mt-2 rounded-lg bg-gray-50 p-3 space-y-2">
      {notice && <p role="status">{notice}</p>}
      {!coaches && !notice && <p role="status">Loading access…</p>}
      {coaches?.filter(coach => coach.role !== 'primary').map(coach => <label key={coach.id} className="grid gap-1 sm:grid-cols-2 items-center">
        <span className="break-words">{coach.label}</span>
        <select className={control+' w-full bg-white text-base sm:text-sm'} value={coach.role ?? ''} disabled={busy}
          aria-label={'Access for '+coach.label}
          onChange={e => {
            const value = e.currentTarget.value;
            void changeAccess(coach, value === 'contributing' || value === 'delivering' ? value : null);
          }}>
          <option value="">No shared access</option>
          <option value="contributing">Plan &amp; coach</option>
          <option value="delivering">View &amp; log results</option>
        </select>
      </label>)}
      {coaches && !coaches.some(coach => coach.role !== 'primary') && <p>No other eligible coaches.</p>}
      <button type="button" className={control} disabled={busy} onClick={() => { setNotice(''); refresh(); }}>Refresh access</button>
    </div>}
  </div>;
}
