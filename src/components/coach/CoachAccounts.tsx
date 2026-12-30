import React, { useEffect, useState } from 'react';
import { Users, UserRoundCog, Layers, MailPlus, RefreshCw } from 'lucide-react';
import { supabase } from '../../cloud/supabase';
import { sendCoachInvite } from '../../cloud/email';
import { blocksCoachInvite, canCancelInvite, coachInviteState, type CoachInviteRow } from '../../lib/coachAccess';
import { ClientCoachAccess } from './ClientCoachAccess';
import { DefaultNewClientSharing } from './DefaultNewClientSharing';
import { ActionDropdown, type ActionDropdownItem } from './ActionDropdown';

type TeamClient = { id: string; name: string };
type TeamTemplate = { id: string; name: string; scope: string; day_count: number };
type TeamCoach = CoachInviteRow & { team_role: string; is_head: boolean; clients: TeamClient[]; templates: TeamTemplate[] };
type TeamAction = 'rename' | 'archive' | 'remove' | 'restore';
const inactive = (coach: TeamCoach) => ['archived_coach', 'removed_coach'].includes(coach.team_role);
const active = (coach: TeamCoach) => coach.team_role === 'coach' && coach.verified && !!coach.coach_id;
const labelFor = (coach: TeamCoach) => coach.display_name || coach.email;

export function CoachAccounts({ onBeforeTransfer, onTransferred, onOpenTemplates }: {
  onOpenTemplates?: () => void;
  onBeforeTransfer?: () => Promise<boolean>;
  onTransferred?: (clientId: string, oldCoachId: string, newCoachId: string) => void;
}) {
  const [allowed, setAllowed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [accessError, setAccessError] = useState(false);
  const [coaches, setCoaches] = useState<TeamCoach[]>([]);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [transfer, setTransfer] = useState<{ id: string; name: string; owner: string; destination: string } | null>(null);

  const loadCoaches = async () => {
    if (!supabase) return;
    const { data, error } = await supabase.rpc('pf_coach_team_directory');
    if (error) setMessage('Could not load coach accounts: ' + error.message);
    else setCoaches(Array.isArray(data) ? data as TeamCoach[] : []);
  };
  useEffect(() => {
    let live = true;
    if (supabase) void supabase.rpc('pf_head_coach').then(async ({ data, error }) => {
      if (!live) return;
      if (error || data !== true) { setAccessError(true); setLoading(false); return; }
      setAllowed(true);
      const result = await supabase!.rpc('pf_coach_team_directory');
      if (!live) return;
      if (result.error) setMessage('Could not load coach accounts: ' + result.error.message);
      else setCoaches(Array.isArray(result.data) ? result.data as TeamCoach[] : []);
      setLoading(false);
    });
    return () => { live = false; };
  }, []);
  if (!supabase) return null;
  if (!allowed) return <p role="status" className="text-sm text-gray-600">{accessError ? 'Coach management is unavailable for this account.' : 'Loading coach access…'}</p>;
  const matching = coaches.find(c => c.email === email.trim().toLowerCase());
  const blocked = matching && blocksCoachInvite(matching);
  const targets = coaches.filter(active);
  const visible = coaches.filter(c => c.team_role !== 'removed_coach' && (showInactive || !inactive(c)) && (labelFor(c) + ' ' + c.email).toLowerCase().includes(search.trim().toLowerCase()));

  const run = async (task: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setMessage('');
    try { await task(); }
    catch (err) { setMessage(err instanceof Error ? err.message : String((err as {message?: string})?.message || 'Operation failed. Try again.')); }
    finally { setBusy(false); }
  };
  const invite = (address: string) => void run(async () => {
    const match = coaches.find(c => c.email === address.trim().toLowerCase());
    if (match && blocksCoachInvite(match)) throw new Error('This account already exists. Manage it from the coach list.');
    const error = await sendCoachInvite(address, false);
    await loadCoaches();
    if (error) throw new Error(error);
    setEmail(''); setMessage('Invitation sent. The coach opens the email and creates and confirms a password.');
  });
  const cancelInvite = (coach: TeamCoach) => {
    if (busy || !canCancelInvite(coach) || !window.confirm('Cancel this invitation? The account and data will be preserved.')) return;
    void run(async () => {
      const { data, error } = await supabase!.rpc('pf_cancel_trainer_invite', { p_email: coach.email });
      if (error) throw error;
      setMessage(data === true ? 'Invitation cancelled.' : 'Invitation was already cancelled.');
      await loadCoaches();
    });
  };
  const manage = (coach: TeamCoach, action: TeamAction, name?: string) => {
    if (!coach.coach_id || busy) return;
    if (action === 'archive' || action === 'remove') {
      if (coach.clients.length) { setExpanded(coach.email); setMessage('Transfer all clients before archiving or removing this coach.'); return; }
      if (!window.confirm((action === 'archive' ? 'Archive' : 'Remove from team') + ' ' + labelFor(coach) + '? Access will be revoked. Removed coaches can be invited again by email; templates and history are retained.')) return;
    }
    void run(async () => {
      const result = await supabase!.rpc('pf_manage_team_coach', { p_coach_id: coach.coach_id, p_action: action, p_display_name: name ?? null });
      if (result.error) throw result.error;
      if (result.data !== true) throw new Error('Coach update was not confirmed.');
      setRename(null); setMessage(action === 'remove' ? 'Coach removed. You can invite this email again.' : 'Coach updated.');
      await loadCoaches();
    });
  };
  const submitTransfer = () => {
    if (!transfer?.destination || busy) return;
    const t = transfer;
    const dest = targets.find(c => c.coach_id === t.destination);
    if (!dest || !window.confirm('Transfer ' + t.name + ' to ' + labelFor(dest) + '? Training history and files stay with the client. Access follows team assignments and organization permissions.')) return;
    void run(async () => {
      if (onBeforeTransfer && !(await onBeforeTransfer())) throw new Error('Save recent changes before transferring a client.');
      const { data, error } = await supabase!.rpc('pf_transfer_team_client', { p_client_id: t.id, p_expected_coach_id: t.owner, p_new_coach_id: t.destination });
      if (error) throw error;
      if (data !== true) throw new Error('Transfer was not confirmed.');
      setTransfer(null);
      onTransferred?.(t.id, t.owner, t.destination);
      setMessage('Client transferred. Refresh the affected coach workspaces to see the complete roster.');
      await loadCoaches();
    });
  };

  const pendingCount = coaches.filter(c => c.team_role === 'pending').length;
  const assignedCount = targets.reduce((n,c) => n+c.clients.length,0);
  const templateCount = targets.reduce((n,c) => n+c.templates.length,0);
  return <section aria-label="Coach team" className="max-w-[1600px] mx-auto min-w-0 space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-2xl sm:text-[28px] font-bold tracking-tight text-[#111827]">Coaches</h1>
      <div className="flex flex-wrap gap-2">
        {onOpenTemplates && <button type="button" onClick={onOpenTemplates} className="min-h-[44px] inline-flex items-center gap-2 px-3 rounded-xl bg-white border border-gray-200 text-sm font-semibold"><Layers className="w-4 h-4"/> My templates</button>}
        <button type="button" disabled={busy || loading} className="min-h-[44px] inline-flex items-center gap-2 px-3 rounded-xl bg-white border border-gray-200 text-sm font-semibold disabled:opacity-50" onClick={() => void run(loadCoaches)}><RefreshCw className="w-4 h-4"/> Refresh</button>
      </div>
    </div>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-3">
      {([{label:'Active coaches',value:targets.length,Icon:UserRoundCog},{label:'Pending invitations',value:pendingCount,Icon:MailPlus},{label:'Assigned clients',value:assignedCount,Icon:Users},{label:'Program templates',value:templateCount,Icon:Layers}]).map(({label,value,Icon}) =>
        <div key={label} className="bg-white border border-gray-200 rounded-2xl p-3 sm:p-4 min-w-0"><Icon className="w-5 h-5 text-[#A16207]" aria-hidden="true"/><p className="text-2xl font-bold mt-1 tabular-nums">{loading ? '—' : value}</p><p className="text-xs sm:text-sm text-gray-600">{label}</p></div>
      )}
    </div>
    <div className="bg-white rounded-2xl border border-gray-200 p-3 sm:p-4 space-y-3">
      <h2 className="font-semibold flex items-center gap-2"><MailPlus className="w-5 h-5 text-[#A16207]"/> Invite a coach</h2>
    <form className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] gap-2" onSubmit={e => { e.preventDefault(); invite(email); }}>
      <input aria-label="Coach email" placeholder="Coach email address" type="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} className="min-w-0 w-full border rounded-xl p-3 text-base" />
      <button disabled={busy || !!blocked} className="min-h-[44px] rounded-xl bg-[#FFC809] text-[#111827] font-semibold px-4 disabled:opacity-40">{matching && matching.team_role !== 'removed_coach' && !blocked ? 'Resend invite' : 'Invite coach'}</button>
    </form>
    {message && <p role="status" className="text-sm mt-3 break-words">{message}</p>}
    </div>
    <DefaultNewClientSharing />
    <div className="flex flex-wrap items-center gap-2"><h2 className="text-lg font-bold mr-auto">Team directory</h2>
      <input aria-label="Search coaches" placeholder="Search coaches" value={search} onChange={e => setSearch(e.target.value)} className="flex-1 min-w-[140px] border rounded-lg px-3 py-2 text-sm" />
      <label className="flex items-center gap-2 text-sm min-h-[44px]"><input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} /> Show inactive</label>
    </div>
    {loading && <p role="status" className="text-sm text-gray-500">Loading coaches…</p>}
    <ul className="grid grid-cols-1 xl:grid-cols-2 items-start gap-3">
      {visible.map(coach => {
        const state = coachInviteState(coach);
        const title = coach.is_head ? 'Head coach' : coach.team_role === 'archived_coach' ? 'Archived' : coach.team_role === 'removed_coach' ? 'Removed' : state === 'active' ? 'Active' : state === 'verification_needed' ? 'Verify email' : 'Pending invitation';
        const actions: ActionDropdownItem[] = coach.coach_id ? [
          { label: 'Edit name', disabled: busy, onSelect: () => setRename({ id: coach.coach_id!, name: coach.display_name }) },
          ...(!coach.is_head && active(coach) ? [
            { label: 'Archive', disabled: busy, onSelect: () => manage(coach, 'archive') },
            { label: 'Remove from team', destructive: true, disabled: busy, onSelect: () => manage(coach, 'remove') }
          ] : []),
          ...(!coach.is_head && inactive(coach) ? [
            { label: 'Restore', disabled: busy, onSelect: () => manage(coach, 'restore') },
            ...(coach.team_role === 'archived_coach' ? [{ label: 'Remove from team', destructive: true, disabled: busy, onSelect: () => manage(coach, 'remove') }] : [])
          ] : [])
        ] : [
          { label: 'Resend invite', disabled: busy, onSelect: () => invite(coach.email) },
          { label: 'Cancel invitation', disabled: busy, destructive: true, onSelect: () => cancelInvite(coach) }
        ];
        return <li key={coach.email} className="bg-white border border-gray-200 rounded-2xl p-3 sm:p-4 min-w-0">
          <div className="flex items-start gap-2">
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-base break-words">{labelFor(coach)}</p>
              {coach.display_name && <p className="text-xs text-gray-500 break-all">{coach.email}</p>}
              <p className={`text-xs font-semibold mt-2 ${active(coach) ? 'text-green-700' : inactive(coach) ? 'text-gray-500' : 'text-amber-700'}`}>{title}</p>
              {active(coach) && <p className="text-xs text-gray-500 mt-1">{coach.is_head ? 'Team management, client allocation and program design' : 'Assigned clients, coaching and program design'}</p>}
              {coach.coach_id && <button type="button" onClick={() => setExpanded(expanded === coach.email ? null : coach.email)} aria-expanded={expanded === coach.email} className="text-sm font-semibold text-[#111827] border border-gray-200 rounded-lg px-3 py-2 mt-2 min-h-[44px] hover:bg-gray-50">{coach.clients.length} clients · {coach.templates.length} templates</button>}
            </div>
            <ActionDropdown label={'More actions for ' + labelFor(coach)} items={actions} />
          </div>
          {rename?.id === coach.coach_id && <form className="flex flex-wrap gap-2 mt-2" onSubmit={e => { e.preventDefault(); manage(coach, 'rename', rename.name); }}>
            <input aria-label="Coach display name" className="flex-1 min-w-0 border rounded-lg p-2" value={rename.name} maxLength={100} required onChange={e => setRename({ id: rename.id, name: e.target.value })} />
            <button disabled={busy || !rename.name.trim()} className="bg-[#111827] text-white rounded-lg px-3 min-h-[44px]">Save name</button>
            <button type="button" onClick={() => setRename(null)} className="px-2 min-h-[44px]">Cancel</button>
          </form>}
          {expanded === coach.email && coach.coach_id && <div className="mt-2 pt-3 border-t space-y-3">
            <div><h3 className="text-sm font-semibold">Assigned clients</h3>
              {coach.clients.length === 0 ? <p className="text-xs text-gray-500">No assigned clients</p> : coach.clients.map(client => <div key={client.id} className="space-y-1 border-b border-gray-100 py-2"><div className="flex items-center justify-between gap-2">
                <span className="text-sm break-words min-w-0">{client.name}</span>
                <button type="button" disabled={busy || targets.every(t => t.coach_id === coach.coach_id)} onClick={() => setTransfer({ id: client.id, name: client.name, owner: coach.coach_id!, destination: '' })} className="text-xs border rounded-lg px-2 min-h-[44px]">Transfer</button>
                </div><ClientCoachAccess clientId={client.id} />
              </div>)}
            </div>
            {transfer?.owner === coach.coach_id && <div className="rounded-lg bg-gray-50 p-3 space-y-2">
              <p className="text-sm font-medium">Transfer {transfer.name}</p>
              <select aria-label="Destination coach" value={transfer.destination} onChange={e => setTransfer({ ...transfer, destination: e.target.value })} className="w-full min-h-[44px] border rounded-lg bg-white px-2">
                <option value="">Choose coach</option>{targets.filter(t => t.coach_id !== transfer.owner).map(t => <option key={t.coach_id!} value={t.coach_id!}>{labelFor(t)}</option>)}
              </select>
              <div className="flex gap-2"><button type="button" disabled={busy || !transfer.destination} onClick={submitTransfer} className="bg-[#111827] rounded-lg text-white px-3 min-h-[44px] disabled:opacity-40">Confirm transfer</button><button type="button" onClick={() => setTransfer(null)} className="min-h-[44px] px-3">Cancel</button></div>
            </div>}
            <div><h3 className="text-sm font-semibold">Program templates · {labelFor(coach)}</h3>
              {coach.templates.length === 0 ? <p className="text-xs text-gray-500">No templates</p> : coach.templates.map(template => <div key={template.id} className="py-1 text-sm break-words">{template.name || 'Untitled template'} <span className="text-xs text-gray-500">· {template.day_count} days</span></div>)}
            </div>
          </div>}
        </li>;
      })}
      {!loading && visible.length === 0 && <li className="text-sm text-gray-500">No coaches found.</li>}
    </ul>
  </section>;
}
