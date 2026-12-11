import { useEffect, useState } from 'react';
import { supabase } from '../../cloud/supabase';

type Access = 'primary' | 'contributing' | 'delivering' | null;
type CoachAccess = { id: string; label: string; role: Access };
const control = 'min-h-[44px] rounded-lg border border-gray-200 px-3';

export function ClientCoachAccess({ clientId }: { clientId: string }) {
  const [open, setOpen] = useState(false);
  const [coaches, setCoaches] = useState<CoachAccess[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!open || !supabase) return;
    let active = true;
    void Promise.resolve(supabase.rpc('pf_list_client_coach_access', { p_client: clientId })).then(({ data, error }) => {
      if (!active) return;
      setCoaches(!error && Array.isArray(data) ? data as CoachAccess[] : undefined);
      setNotice(error ? 'Could not load coach access.' : '');
    }).catch(() => { if (active) setNotice('Could not load coach access.'); });
    return () => { active = false; };
  }, [clientId, open, reload]);

  const changeAccess = async (coach: CoachAccess, role: Access) => {
    if (!supabase || busy || role === 'primary') return;
    if (role === null && !window.confirm('Remove shared access for ' + coach.label + '?')) return;
    setBusy(true);
    try {
      const { error } = await supabase.rpc('pf_set_client_coach_access', {
        p_client: clientId, p_coach: coach.id, p_role: role, p_expected: coach.role,
      });
      if (error) {
        setNotice(error.code === '40001' ? 'Another admin changed access. Refresh before trying again.' : 'Could not change coach access.');
        return;
      }
      setCoaches(previous => previous?.map(row => row.id === coach.id ? { ...row, role } : row));
      setNotice('Coach access updated.');
    } catch { setNotice('Could not confirm coach access. Refresh before trying again.'); }
    finally { setBusy(false); }
  };

  return <div className="min-w-0 text-sm">
    <button type="button" className={control} aria-expanded={open} onClick={() => setOpen(!open)}>Shared access</button>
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
      <button type="button" className={control} disabled={busy} onClick={() => setReload(value => value+1)}>Refresh access</button>
    </div>}
  </div>;
}
