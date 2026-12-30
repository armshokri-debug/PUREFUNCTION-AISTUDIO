import { useState } from 'react';
import { supabase } from '../../cloud/supabase';

type Coach = { id: string; label: string; enabled: boolean };
export function DefaultNewClientSharing() {
  const [rows,setRows] = useState<Coach[]>();
  const [selected,setSelected] = useState<string[]>([]);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const load = async () => {
    if (!supabase || busy) return;
    setBusy(true); setMessage('');
    try {
      const { data,error } = await supabase.rpc('pf_list_default_new_client_coaches');
      if (error || !Array.isArray(data)) throw Error('Default sharing is unavailable. No access was changed.');
      const list = data as Coach[];
      setRows(list); setSelected(list.filter(row=>row.enabled).map(row=>row.id));
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not load default sharing.'); }
    finally { setBusy(false); }
  };
  const save = async () => {
    if (!supabase || busy || !rows || !window.confirm('Give the selected coaches Plan & Coach access to every newly created client? Existing clients are unchanged.')) return;
    setBusy(true); setMessage('');
    try {
      const { data,error } = await supabase.rpc('pf_set_default_new_client_coaches',{
        p_coaches:selected,p_expected:rows.filter(row=>row.enabled).map(row=>row.id)
      });
      if (error || !Array.isArray(data)) throw Error('Default sharing was not confirmed. Refresh before retrying.');
      const fresh = data as Coach[];
      const enabled = fresh.filter(row=>row.enabled).map(row=>row.id);
      if (JSON.stringify([...enabled].sort())!==JSON.stringify([...selected].sort())) throw Error('Default sharing was not confirmed. Refresh before retrying.');
      setRows(fresh); setSelected(enabled); setMessage('Default access saved. Only future clients are affected.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not save default sharing.'); }
    finally { setBusy(false); }
  };
  return <section className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3" aria-label="Default shared access for new clients">
    <h2 className="font-semibold">Default shared access for new clients</h2>
    <p className="text-sm">Choose the verified trainers who should automatically receive Plan &amp; Coach access to newly created clients. Primary ownership is unchanged.</p>
    <button type="button" disabled={busy} className="pf-program-secondary min-h-[44px]" onClick={() => void load()}>{rows ? 'Refresh default access' : 'Configure default access'}</button>
    {rows && <><fieldset disabled={busy} className="space-y-2">{rows.map(row=><label key={row.id} className="flex items-center min-h-[44px] gap-2"><input type="checkbox" checked={selected.includes(row.id)} onChange={event=>setSelected(prev=>event.target.checked?[...prev,row.id]:prev.filter(id=>id!==row.id))}/>{row.label}</label>)}</fieldset>
      <button type="button" className="pf-program-primary min-h-[44px]" disabled={busy} onClick={() => void save()}>Save default access</button></>}
    {message && <p role="status" className="text-sm">{message}</p>}
  </section>;
}
