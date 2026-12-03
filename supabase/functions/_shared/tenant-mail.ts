// Server-controlled settings; never accept tenant identity or redirect targets from requests.
export interface TenantMailConfig {
  brand: string;
  appUrl: string;
  from: string;
  transactionalFrom: string;
  enabled: boolean;
}
type GetEnv = (name: string) => string | undefined;
const legacyHosts = new Set([
  'armshokri-debug.github.io','audiovido.github.io','purefunction-live.pages.dev',
  'rugwzvztweiffprkxfdc.supabase.co','nsshdxxdvzzxlmdomixf.supabase.co'
]);
const forbiddenHost = (hostname: string) => legacyHosts.has(hostname.toLowerCase().replace(/\.$/,''));
function origin(raw: string | undefined, field: string, app = false): string {
  let u: URL;
  try { u = new URL(raw ?? ''); } catch { throw Error('Invalid tenant '+field); }
  if ((app ? u.protocol !== 'https:' : !['https:','http:'].includes(u.protocol)) ||
      u.username || u.password || u.pathname !== '/' || u.search || u.hash ||
      forbiddenHost(u.hostname)) throw Error('Invalid tenant '+field);
  if(app && (!u.hostname.includes('.') || u.port || /^(localhost|127\.|0\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname))) throw Error('Invalid tenant app origin');
  return u.origin;
}
export function readTenantMail(get: GetEnv): TenantMailConfig | null {
  const mode = get('PF_DEPLOYMENT_MODE')?.trim();
  if (!mode) {
    if (['PF_TENANT_BRAND','PF_TENANT_BACKEND_URL','PF_TENANT_MAIL_DOMAIN','PF_TENANT_MAIL_ENABLED'].some(k=>get(k)!==undefined))
      throw Error('Tenant mail configuration requires explicit deployment mode');
    const runtime=get('SUPABASE_URL');
    // Only the two known legacy projects and local test deployments may omit mode.
    if(runtime) {
      const u=new URL(runtime);
      const legacy=['https://rugwzvztweiffprkxfdc.supabase.co','https://nsshdxxdvzzxlmdomixf.supabase.co'].includes(u.origin);
      const local=u.protocol==='http:'&&(/^(localhost|127\.0\.0\.1|kong|supabase_kong_[a-z0-9_-]+)$/.test(u.hostname));
      if(!legacy&&!local) throw Error('Independent backend requires explicit tenant configuration');
    }
    return null;
  }
  if(mode!=='tenant') throw Error('Unknown deployment mode');
  const app = origin(get('APP_URL'),'app URL',true);
  const backend = origin(get('PF_TENANT_BACKEND_URL'),'backend URL');
  if(backend!==origin(get('SUPABASE_URL'),'runtime backend URL') || backend===app) throw Error('Tenant backend mismatch');
  const brand=get('PF_TENANT_BRAND')?.trim()??'';
  if(!brand || brand.length>80 || /[<>"\r\n\u0000-\u001f]/.test(brand)) throw Error('Invalid tenant brand');
  const domain=get('PF_TENANT_MAIL_DOMAIN')?.trim().toLowerCase()??'';
  if(!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
      ['gmail.com','googlemail.com','resend.dev','notify.pure-function.com','pure-function.com'].some(d=>domain===d||domain.endsWith('.'+d))) throw Error('Dedicated sender domain required');
  const sender=(value:string|undefined)=>{
    const address=value?.trim().toLowerCase()??'';
    if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(address) || address.length>254 || address.split('@')[1]!==domain) throw Error('Tenant sender address mismatch');
    return brand+' <'+address+'>';
  };
  const enabled=get('PF_TENANT_MAIL_ENABLED');
  if(enabled!==undefined && !['true','false'].includes(enabled)) throw Error('Invalid mail enable flag');
  return Object.freeze({brand,appUrl:app+'/',from:sender(get('EMAIL_FROM')),
    transactionalFrom:sender(get('TRANSACTIONAL_EMAIL_FROM')),enabled:enabled==='true'});
}
