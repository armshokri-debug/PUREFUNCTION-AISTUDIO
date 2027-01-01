/** Build-time policy only. This does not configure production or authorize signing. */
export const isIOSMode = mode => mode === 'ios-demo' || mode === 'ios-cloud';

function isPublishableKey(key) {
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
  try {
    const parts = key.split('.');
    if (parts.length !== 3) return false;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.role === 'anon';
  } catch { return false; }
}

/** Never send configured values to logs; a real endpoint still needs owner verification. */
export function validateIOSBuildEnv(mode, env) {
  if (!isIOSMode(mode)) return;
  const url = env.VITE_SUPABASE_URL?.trim() ?? '';
  const key = env.VITE_SUPABASE_ANON_KEY?.trim() ?? '';
  if (env.VITE_ERROR_ENDPOINT?.trim()) {
    throw new Error('iOS preparation disables external error delivery until the native privacy audit passes.');
  }
  if (mode === 'ios-demo') {
    if (url || key) throw new Error('iOS demo builds must not have a backend configured.');
    return;
  }
  let target;
  try { target = new URL(url); } catch { throw new Error('iOS cloud build requires a verified HTTPS API URL.'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
      target.hostname === 'rugwzvztweiffprkxfdc.supabase.co') {
    throw new Error('iOS cloud build requires a current HTTPS API URL, not the retired project.');
  }
  if (!isPublishableKey(key)) throw new Error('iOS cloud build requires an anon or publishable key, never a service-role or secret key.');
}

/** Only native HTML gets accessible zoom and a local app-shell marker. */
export function transformIOSHtml(html, mode) {
  if (!isIOSMode(mode)) return html;
  if (!html.includes('<head>') || !html.includes('maximum-scale=1.0, user-scalable=no, ')) {
    throw new Error('Unexpected HTML baseline: review the iOS viewport transform.');
  }
  return html
    .replace('<head>', '<head>\n    <meta name="pf-native-build" content="' + mode + '" />')
    .replace('maximum-scale=1.0, user-scalable=no, ', '')
    .replace(/^[ \t]*<link rel="manifest"[^>]*>\r?\n/gm, '')
    .replace(/^[ \t]*<meta name="(?:apple-mobile-web-app-[^"]+|mobile-web-app-capable)"[^>]*>\r?\n/gm, '')
    .replace(/^[ \t]*<link[^>]*href="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>\r?\n/gm, '');
}
