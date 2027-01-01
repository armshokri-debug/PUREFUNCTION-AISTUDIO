import React, { useState } from 'react';
import { useSecureNotes } from '../../cloud/secureNotes';
import { MessageSquareQuote } from 'lucide-react';
import { ClientProfile } from '../../types';
import { formatDate, formatTimeOfDay, localDateOf, newId } from '../../lib/workouts';
import { useSession } from '../../cloud/Session';
import { supabase } from '../../cloud/supabase';

/** Notes the coach chose to share, newest (pinned first). */
export const CoachNotesCard: React.FC<{ client: ClientProfile; workspace?: boolean }> = ({ client, workspace }) => {
  const { profile } = useSession();
  const { notes: secureNotes, error, ready, busy, noteEntry, addClientNote } = useSecureNotes(client);
  const [text, setText] = useState('');
  const [noteId, setNoteId] = useState(() => newId('note'));
  const notes = secureNotes
    .filter((n) => n.shared && (workspace || n.author_id !== profile?.id || !n.author_id))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.date.localeCompare(a.date))
    .slice(0, workspace ? undefined : 2);
  if (error && !workspace) return <p role="status" className="text-sm text-gray-500 mb-4">Shared notes are temporarily unavailable.</p>;
  if (!notes.length && !workspace) return null;
  return (
    <section className="pf-surface bg-white rounded-[28px] border border-gray-100 shadow-[0_2px_14px_rgba(0,0,0,0.04)] p-3 sm:p-4 mb-3">
      <h2 className="text-sm font-bold text-[#111827] flex items-center gap-2">
        <MessageSquareQuote className="w-4 h-4 text-[#B45309]" /> {workspace ? 'Notes' : 'From your coach'}
      </h2>
      {workspace && error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {workspace && supabase && profile?.role === 'client' && noteEntry && <form className="mt-3 space-y-2" onSubmit={async e => {
        e.preventDefault();
        if (text.trim() && await addClientNote(noteId,text.trim())) { setText(''); setNoteId(newId('note')); }
      }}>
        <label className="block text-sm">Note for your coaches<textarea value={text} maxLength={4000} disabled={busy}
          onChange={e => { setText(e.target.value); setNoteId(newId('note')); }} className="block border border-gray-200 rounded-xl p-2 w-full min-h-[44px]" /></label>
        <button disabled={!ready || busy || !text.trim()} className="pf-program-primary min-h-[44px]">Send note</button>
      </form>}
      <ul className="mt-2 divide-y divide-gray-100">
        {notes.map((n) => (
          <li key={n.id} className="py-2">
            <p className="text-sm text-[#111827] whitespace-pre-wrap">{n.text}</p>
            <span className="text-[11px] text-gray-500">{n.author_id === profile?.id && n.author_id ? 'You · ' : ''}{formatDate(n.authored_at ? localDateOf(n.authored_at) : n.date)}{n.authored_at ? ` · ${formatTimeOfDay(n.authored_at)}` : ''}</span>
          </li>
        ))}
      </ul>
    </section>
  );
};
