import { createHash } from 'node:crypto';

const sha = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const fingerprint = value => createHash('sha256').update(value).digest('hex');

export function originOf(value) {
  if (typeof value !== 'string' || value.trim() !== value) throw new Error('A dedicated origin is required.');
  const url = new URL(value);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      !(url.protocol === 'https:' || loopback && url.protocol === 'http:')) {
    throw new Error('Use an HTTPS origin or a loopback HTTP origin.');
  }
  return url.origin;
}

function requirePublicKey(key) {
  if (typeof key === 'string' && /^sb_publishable_[\w-]+$/.test(key)) return;
  if (typeof key === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(key)) {
    try {
      if (JSON.parse(Buffer.from(key.split('.')[1], 'base64url')).role === 'anon') return;
    } catch { /* fail closed */ }
  }
  throw new Error('Provisioning requires a publishable browser API key.');
}

// Hash public key material, independent of kid/alg or list order.
export function signingIdentities(jwks) {
  if (!Array.isArray(jwks?.keys) || !jwks.keys.length) throw new Error('A public asymmetric Auth signing key is required.');
  return jwks.keys.map(key => {
    const fields = { EC: ['crv','kty','x','y'], RSA: ['e','kty','n'], OKP: ['crv','kty','x'] }[key.kty];
    if (!Array.isArray(fields) || fields.some(k => typeof key[k] !== 'string' || !key[k])) {
      throw new Error('Invalid Auth signing key.');
    }
    return fingerprint(JSON.stringify(Object.fromEntries(fields.map(k => [k, key[k]]))));
  });
}

export function validateRelease(plan, control, tenant, state) {
  requirePublicKey(tenant.key);
  const app = originOf(plan.appOrigin);
  const api = originOf(plan.apiOrigin);
  const current = plan.existing;
  const otherOrigins = [originOf(current.appOrigin), originOf(current.apiOrigin), control.origin];
  if (api !== tenant.origin || app === api || otherOrigins.includes(app) || otherOrigins.includes(api) ||
      !uuid.test(plan.tenantId) || !uuid.test(current.tenantId) || current.tenantId === plan.tenantId ||
      plan.tenantId !== state.id || plan.revision !== state.revision ||
      ![current.publicKeySha, current.workerTokenSha, current.emailCredentialSha].every(value => sha.test(value)) ||
      !Array.isArray(current.signingKeyShas) || !current.signingKeyShas.length ||
      !current.signingKeyShas.every(value => sha.test(value)) ||
      fingerprint(tenant.key) === current.publicKeySha || fingerprint(tenant.bearer) === current.workerTokenSha ||
      !['storageId','backupId'].every(key => /^[\w.-]{2,100}$/.test(plan[key] ?? '') &&
        /^[\w.-]{2,100}$/.test(current[key] ?? '') && plan[key] !== current[key])) {
    throw new Error('The release assignment or tenant isolation inventory does not match.');
  }
  const mail = plan.email;
  if (originOf(mail.appUrl) !== app || originOf(mail.authSiteUrl) !== app || mail.brand !== state.name ||
      !Array.isArray(mail.redirects) || !mail.redirects.length || !mail.redirects.every(url => originOf(url) === app) ||
      !/^\S+@[^@\s]+\.[^@\s]+$/.test(mail.sender ?? '') || !sha.test(mail.credentialSha) ||
      mail.credentialSha === current.emailCredentialSha || !['sink','verified-provider'].includes(mail.transport)) {
    throw new Error('The private email configuration inventory does not match the tenant.');
  }
  return { mode: 'cloud', tenantId: state.id, supabaseUrl: api, supabaseKey: tenant.key,
    name: state.name, accent: state.accent, useBaselineMark: false };
}
