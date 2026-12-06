#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

function connection(prefix, bearerName) {
  const origin = new URL(process.env[`${prefix}_URL`] ?? '');
  const key = process.env[`${prefix}_API_KEY`];
  const bearer = process.env[bearerName];
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname);
  if (!key || !bearer || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== '/' || !(origin.protocol === 'https:' || loopback && origin.protocol === 'http:')) {
    throw new Error('Use an HTTPS API origin or a loopback tunnel and dedicated credentials.');
  }
  return { origin: origin.origin, key, bearer };
}

async function rpc(connection, name, args) {
  const response = await fetch(`${connection.origin}/rest/v1/rpc/${name}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      apikey: connection.key,
      authorization: `Bearer ${connection.bearer}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const code = typeof result?.code === 'string' && /^[A-Z0-9]{5,8}$/.test(result.code) ? ` (${result.code})` : '';
    throw new Error(`${name} returned HTTP ${response.status}${code}.`);
  }
  return result;
}

async function provision(slug) {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(slug ?? '')) {
    throw new Error('A valid registered organization slug is required.');
  }
  const control = connection('PF_CONTROL', 'PF_CONTROL_WORKER_TOKEN');
  const tenant = connection('PF_TENANT', 'PF_TENANT_WORKER_TOKEN');
  if (control.origin === tenant.origin || control.key === tenant.key || control.bearer === tenant.bearer) {
    throw new Error('The control plane and tenant require separate endpoints and credentials.');
  }
  const state = await rpc(control, 'pf_platform_desired', { p_slug: slug });
  if (!state || state.slug !== slug || state.id !== process.env.PF_EXPECTED_TENANT_ID) {
    throw new Error('The requested organization does not match the provisioner assignment.');
  }
  const receipt = await rpc(tenant, 'pf_tenant_apply', {
    p_tenant: state.id,
    p_revision: state.revision,
    p_name: state.name,
    p_accent: state.accent,
    p_owner_email: state.owner_email,
    p_subscription: state.subscription,
    p_term_end: state.term_end,
    p_max_clients: state.max_clients,
    p_max_coaches: state.max_coaches
  });
  if (receipt?.id !== state.id || receipt.revision !== state.revision ||
      ![receipt.clients_used, receipt.coaches_used].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Tenant receipt does not match the requested organization and revision.');
  }
  await rpc(control, 'pf_platform_record_applied', {
    p_id: receipt.id, p_revision: receipt.revision,
    p_clients: receipt.clients_used, p_coaches: receipt.coaches_used
  });
  return receipt;
}

async function main() {
  const [command, argument, ...extra] = process.argv.slice(2);
  if (extra.length || !['list', 'create', 'update', 'apply'].includes(command) ||
      (command === 'list' ? argument !== undefined : !argument)) {
    throw new Error('Usage: admin.mjs list | create <json-file> | update <json-file> | apply <slug>');
  }
  if (command === 'apply') return provision(argument);
  const control = connection('PF_CONTROL', 'PF_CONTROL_OPERATOR_TOKEN');
  if (command === 'list') return rpc(control, 'pf_platform_snapshot', {});
  const data = JSON.parse(await readFile(argument, 'utf8'));
  const args = { p_name: data.name, p_accent: data.accent, p_plan: data.plan, p_term_end: data.termEnd };
  if (command === 'create') {
    return rpc(control, 'pf_platform_create', { ...args, p_slug: data.slug, p_owner_email: data.ownerEmail });
  }
  return rpc(control, 'pf_platform_update', {
    ...args, p_id: data.id, p_revision: data.revision, p_subscription: data.subscription
  });
}

main().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
  // Avoid printing request bodies, remote error details or credentials.
  console.error(error instanceof SyntaxError ? 'Invalid administration JSON.' :
    error.message === 'Invalid URL' ? 'A configured API origin is required.' :
    error.code ? 'Administration input could not be read.' : error.message);
  process.exitCode = 1;
});
