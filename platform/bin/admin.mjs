#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fingerprint, originOf, signingIdentities, validateRelease } from './tenant-release.mjs';

function connection(prefix, bearerName) {
  const origin = originOf(process.env[`${prefix}_URL`]);
  const key = process.env[`${prefix}_API_KEY`];
  const bearer = process.env[bearerName];
  if (!key || !bearer) throw new Error('Dedicated API credentials are required.');
  return { origin, key, bearer };
}

async function rpc(connection, name, args) {
  const response = await fetch(`${connection.origin}/rest/v1/rpc/${name}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      apikey: connection.key,
      ...(connection.bearer ? { authorization: `Bearer ${connection.bearer}` } : {}),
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

async function provision(slug, plan) {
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
  const config = plan && validateRelease(plan, control, tenant, state);
  const anonymous = { ...tenant, bearer: tenant.key.startsWith('sb_publishable_') ? null : tenant.key };
  if (config) {
    const response = await fetch(tenant.origin + '/auth/v1/.well-known/jwks.json', {
      redirect: 'error', headers: { apikey: tenant.key }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error('Unable to verify the new tenant Auth signing identity.');
    const signing = signingIdentities(await response.json());
    if (signing.some(sha => plan.existing.signingKeyShas.includes(sha))) {
      throw new Error('The new tenant shares an Auth signing key with the existing tenant.');
    }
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
  if (config) {
    const brand = await rpc(anonymous, 'pf_tenant_brand', {});
    if (brand?.id !== state.id || brand.name !== config.name || brand.accent !== config.accent) {
      throw new Error('The tenant brand is not verified. Keep routing private and retry the same revision.');
    }
  }
  await rpc(control, 'pf_platform_record_applied', {
    p_id: receipt.id, p_revision: receipt.revision,
    p_clients: receipt.clients_used, p_coaches: receipt.coaches_used
  });
  return config ? { receipt, tenantConfig: config } : receipt;
}

async function main() {
  const [command, argument, ...extra] = process.argv.slice(2);
  if (extra.length || !['list', 'create', 'update', 'apply', 'provision'].includes(command) ||
      (command === 'list' ? argument !== undefined : !argument)) {
    throw new Error('Usage: admin.mjs list | create <json-file> | update <json-file> | apply <slug> | provision <private-plan.json>');
  }
  if (command === 'apply') return provision(argument);
  if (command === 'provision') {
    const bytes = await readFile(argument);
    if (fingerprint(bytes) !== process.env.PF_PROVISION_PLAN_SHA) {
      throw new Error('The private provisioning plan SHA-256 does not match.');
    }
    const plan = JSON.parse(bytes);
    return provision(plan.slug, plan);
  }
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
