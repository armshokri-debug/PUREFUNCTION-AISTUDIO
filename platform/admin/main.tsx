import { createClient, type Session } from '@supabase/supabase-js';
import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';

interface Plan {
  code: string;
  max_clients: number;
  max_coaches: number;
}

interface Tenant {
  id: string;
  name: string;
  slug: string;
  accent: string;
  plan: string;
  term_end: string;
  subscription: string;
  revision: number;
  provisioning: 'applied' | 'pending';
  clients_used: number | null;
  coaches_used: number | null;
  max_clients: number;
  max_coaches: number;
}

interface Snapshot {
  plans: Plan[];
  tenants: Tenant[];
}

const url = import.meta.env.VITE_PF_CONTROL_URL;
const key = import.meta.env.VITE_PF_CONTROL_API_KEY;
const control = url && key ? createClient(url, key, {
  auth: { storageKey: 'pf-platform-admin', detectSessionInUrl: false }
}) : null;
const dateInputValue = (value: string) => {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
};

function Admin() {
  const [session, setSession] = useState<Session | null | undefined>();
  const [loaded, setLoaded] = useState<{ userId: string; snapshot: Snapshot } | null>(null);
  const snapshot = loaded?.userId === session?.user.id ? loaded?.snapshot : null;
  const [editing, setEditing] = useState<Tenant | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const listener = control?.auth.onAuthStateChange((_event, current) => setSession(current));
    return () => listener?.data.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    const userId = session?.user.id;
    if (!userId || !control) {
      setLoaded(null);
      setEditing(null);
      return;
    }
    let ignore = false;
    void control.rpc('pf_platform_snapshot').then(({ data, error }) => {
      if (ignore) return;
      if (error || !data || !Array.isArray(data.plans) || !Array.isArray(data.tenants)) {
        setLoaded(null);
        setError('Administration access is unavailable for this account.');
      } else {
        setLoaded({ userId, snapshot: data as Snapshot });
      }
    });
    return () => { ignore = true; };
  }, [session?.user.id, refresh]);

  useEffect(() => { setEditing(null); }, [session?.user.id]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!control) return;
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const result = await control.auth.signInWithPassword({
        email: String(values.get('email')).trim(),
        password: String(values.get('password'))
      });
      if (result.error) setError('Sign-in failed.');
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!control) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const enteredDate = String(values.get('termEnd'));
    const term = new Date(enteredDate);
    if (!Number.isFinite(term.getTime())) {
      setError('Enter a valid trial or subscription end time.');
      return;
    }
    const termEnd = editing && enteredDate === dateInputValue(editing.term_end) ? editing.term_end : term.toISOString();
    const settings = { p_name: values.get('name'), p_accent: values.get('accent'), p_plan: values.get('plan'), p_term_end: termEnd };
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = editing
        ? await control.rpc('pf_platform_update', {
          ...settings, p_id: editing.id, p_revision: editing.revision, p_subscription: values.get('subscription')
        })
        : await control.rpc('pf_platform_create', {
          ...settings, p_slug: values.get('slug'), p_owner_email: values.get('ownerEmail')
        });
      if (result.error) {
        setError(result.error.code === 'PT409' ? 'Organization changed. Refresh and retry.' : 'The organization could not be saved.');
        if (result.error.code === 'PT409') setEditing(null);
      } else {
        form.reset();
        setEditing(null);
        setNotice('Saved. Configuration will appear as applied after provisioning.');
      }
      setRefresh(current => current + 1);
    } finally {
      setBusy(false);
    }
  }

  return <main>
    <header>
      <h1>Organization administration</h1>
      {session && <button type="button" onClick={() => {
        setError('');
        setNotice('');
        void control?.auth.signOut().then(result => {
          if (result.error) setError('Sign-out failed.');
        });
      }}>Sign out</button>}
    </header>
    {!control && <p role="alert">Administration is unavailable.</p>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {control && session === null && <form onSubmit={signIn}>
      <label>Email<input name="email" type="email" autoComplete="username" required /></label>
      <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
      <button disabled={busy}>Sign in</button>
    </form>}
    {session && snapshot && <>
      <h2>{editing ? `Edit ${editing.name}` : 'New organization'}</h2>
      <form key={editing?.id ?? 'new'} onSubmit={save}>
        <label>Organization name<input name="name" defaultValue={editing?.name} maxLength={100} required /></label>
        {!editing && <>
          <label>Organization slug<input name="slug" pattern="[a-z0-9][a-z0-9\-]{1,61}[a-z0-9]" required /></label>
          <label>Owner email<input name="ownerEmail" type="email" maxLength={254} required /></label>
        </>}
        <label>Brand accent<input name="accent" type="color" defaultValue={editing?.accent ?? '#f5b800'} required /></label>
        <label>Plan<select name="plan" defaultValue={editing?.plan}>
          {snapshot.plans.map(plan => <option key={plan.code} value={plan.code}>
            {plan.code} · {plan.max_clients} clients · {plan.max_coaches} coaches
          </option>)}
        </select></label>
        {editing && <label>Subscription<select name="subscription" defaultValue={editing.subscription}>
          <option value="trial">Trial</option><option value="active">Active</option>
          <option value="past_due">Past due</option><option value="canceled">Canceled</option>
        </select></label>}
        <label>{editing ? 'Subscription ends' : 'Trial ends'}<input name="termEnd" type="datetime-local" step="1"
          defaultValue={editing ? dateInputValue(editing.term_end) : undefined} required /></label>
        <button disabled={busy}>{editing ? 'Save organization' : 'Create organization'}</button>
        {editing && <button type="button" onClick={() => setEditing(null)} disabled={busy}>Cancel</button>}
      </form>
      <header><h2>Organizations</h2><button type="button" disabled={busy} onClick={() => setRefresh(current => current + 1)}>Refresh</button></header>
      {snapshot.tenants.length === 0 && <p>No organizations yet.</p>}
      {snapshot.tenants.map(tenant => <article key={tenant.id}>
        <div>
          <strong>{tenant.name}</strong>
          <p>{tenant.slug} · {tenant.plan} · {tenant.subscription.replace('_', ' ')}</p>
          <p>{tenant.provisioning === 'applied' ? 'Applied' : 'Pending provisioning'}
            {tenant.clients_used !== null && tenant.coaches_used !== null &&
              ` · Last reported: ${tenant.clients_used}/${tenant.max_clients} clients, ${tenant.coaches_used}/${tenant.max_coaches} coaches`}
          </p>
        </div>
        <button type="button" disabled={busy} onClick={() => { setEditing(tenant); setError(''); setNotice(''); }}>Edit</button>
      </article>)}
    </>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Admin />);
