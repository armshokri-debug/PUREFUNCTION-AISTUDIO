import { useEffect, useRef, useState } from 'react';
import { assignmentProgramLabel, assignmentWeekdays, matchAssignmentNames, resolveProgramQuery } from '../../lib/assignmentIntent';
import { interpretAssignment } from '../../lib/assignmentAssistant';
import type { AssignmentIntent, AssignmentIntentReview, ProgramLibraryRow } from '../../lib/trainerPrograms';
import { todayISO } from '../../lib/workouts';
import type { ClientProfile } from '../../types';
import { useAssignmentDictation } from './useAssignmentDictation';

const field = 'w-full min-w-0 min-h-[44px] rounded-xl border border-gray-200 bg-white px-3 text-base';
const action = 'pf-program-secondary min-h-[44px]';

export function AssignmentAssistantPanel({ programs, clients, initialClient, onReview, onInvalidate, disabled }: {
  programs: ProgramLibraryRow[];
  clients: ClientProfile[];
  initialClient?: string;
  onInvalidate: () => void;
  disabled: boolean;
  onReview: (programId: string, clientId: string, intent: AssignmentIntent) => void;
}) {
  const [input, setInput] = useState('');
  const [source, setSource] = useState<AssignmentIntent['source']>('text');
  const [review, setReview] = useState<AssignmentIntentReview>();
  const [program, setProgram] = useState('');
  const [client, setClient] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => pending.current?.abort(), []);

  function edit(text: string, method: AssignmentIntent['source']) {
    pending.current?.abort();
    if (!disabled) onInvalidate();
    setReview(undefined);
    setInput(text);
    setSource(method);
    setError('');
  }
  const voice = useAssignmentDictation(text => edit(text, 'voice'));

  const candidatePrograms = review ? resolveProgramQuery(review.intent.programQuery, programs) : [];
  const candidateClients = review?.intent.clientQuery ?
    matchAssignmentNames(review.intent.clientQuery, clients, c => c.name) : [];
  const programOptions = candidatePrograms.length ? candidatePrograms : programs;
  const clientOptions = candidateClients.length ? candidateClients : clients;
  const chosenProgram = programOptions.find(row => row.data.id === program);
  const chosenClient = clientOptions.find(row => row.id === client);

  async function parse() {
    voice.cancel();
    onInvalidate();
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setReview(undefined);
    setError('');
    try {
      const next = await interpretAssignment(input, source, todayISO(), controller.signal);
      if (controller.signal.aborted) return;
      const matches = resolveProgramQuery(next.intent.programQuery, programs);
      const people = next.intent.clientQuery ? matchAssignmentNames(next.intent.clientQuery, clients, c => c.name) : [];
      setProgram(matches.length === 1 ? matches[0].data.id : '');
      setClient(people.length === 1 ? people[0].id : (!next.intent.clientQuery && initialClient ? initialClient : ''));
      setReview(next);
    } catch {
      if (!controller.signal.aborted) setError('The request could not be read. Edit it and try again.');
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }

  return <details onToggle={event => { if (!event.currentTarget.open) voice.cancel(); }} className="rounded-xl border border-gray-200 p-3 min-w-0">
    <summary className="min-h-[44px] py-3 font-semibold cursor-pointer">Assignment assistant</summary>
    <fieldset className="space-y-3 min-w-0" disabled={disabled}>
      <label className="block text-sm font-semibold">Assignment request
        <textarea className={field + ' block py-2'} rows={3} maxLength={600} value={input}
          onChange={e => { voice.cancel(); edit(e.target.value, source); }}
          placeholder="Assign PF-024 to Alex starting next Monday on Mon, Wed and Fri for 2 months" />
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={action} disabled={!input.trim() || voice.listening} onClick={() => void parse()}>Read request</button>
        {voice.supported && (voice.listening ?
          <button type="button" className={action} onClick={voice.cancel}>Cancel dictation</button> :
          <button type="button" className={action} onClick={() => void voice.start()}>Dictate on device</button>)}
      </div>
      {(voice.status || !voice.supported) && <p role="status" className="text-sm">{voice.status || 'On-device dictation is unavailable here. Type your request.'}</p>}
      {error && <p role="alert">{error}</p>}
      {review && <div className="space-y-2" aria-label="Interpreted assignment" role="region">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="min-w-0">Program match<select aria-label="Program match" className={field} value={program} onChange={e => { onInvalidate(); setProgram(e.target.value); }}>
            <option value="">Choose a program</option>
            {programOptions.map(row => <option key={row.data.id} value={row.data.id}>{assignmentProgramLabel(row)}</option>)}
          </select></label>
          <label className="min-w-0">Client match<select aria-label="Client match" className={field} value={client} onChange={e => { onInvalidate(); setClient(e.target.value); }}>
            <option value="">Choose a client</option>
            {clientOptions.map(row => <option key={row.id} value={row.id}>
              {row.name}{clientOptions.filter(other => other.name.trim().toLowerCase() === row.name.trim().toLowerCase()).length > 1 ? ' · ' + row.email : ''}
            </option>)}
          </select></label>
        </div>
        {(candidatePrograms.length !== 1 || (candidateClients.length !== 1 && !chosenClient)) &&
          <p className="text-sm">Choose the exact program and client when the request has multiple matches or no match.</p>}
        <ul className="text-sm space-y-1">
          {review.intent.schedule.start && <li>Start {review.intent.schedule.start}</li>}
          {review.intent.schedule.weekdays && <li>Training days {review.intent.schedule.weekdays.map(day => assignmentWeekdays[day]).join(', ')}</li>}
          {review.intent.frequency && <li>{review.intent.frequency} sessions per week requested</li>}
          {review.intent.schedule.duration && <li>
            {review.intent.schedule.duration.value} {review.intent.schedule.duration.unit === 'months' ? 'calendar months' : 'fixed weeks'}
          </li>}
          {review.unresolved.map(issue => <li key={issue}>{issue}</li>)}
          {review.suggestedWeekdays && <li>Suggested days for review {review.suggestedWeekdays.map(day => assignmentWeekdays[day]).join(', ')}</li>}
        </ul>
        <button type="button" className={action} disabled={!chosenProgram || !chosenClient || voice.listening}
          onClick={() => chosenProgram && chosenClient && onReview(chosenProgram.data.id, chosenClient.id, review.intent)}>
          Review schedule
        </button>
      </div>}
    </fieldset>
  </details>;
}
