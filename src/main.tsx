import { createRoot } from 'react-dom/client';
import './index.css';
import { loadTenantConfig, setActiveTenant, type RuntimeTenant } from './cloud/tenantConfig';
import {
  enableEndpointSink,
  installGlobalErrorMonitoring,
  setMonitorContext
} from './lib/monitoring';

// Failure monitoring starts before the first render, so a first-screen crash is
// recorded too. Everything here is best effort: it never throws and never waits.
installGlobalErrorMonitoring();

const root = createRoot(document.getElementById('root')!);

/** Fail closed: an origin whose configuration is missing or wrong renders nothing else. */
function renderUnavailable() {
  root.render(
    <main className="p-6" role="alert">
      <p>This workspace is unavailable.</p>
      <button type="button" className="min-h-11 underline" onClick={() => location.reload()}>Retry</button>
    </main>
  );
}

function renderFatal() {
  root.render(
    <main role="alert" className="max-w-md mx-auto p-6 space-y-3">
      <h1 className="font-bold text-xl">The workspace could not load</h1>
      <p>Check your connection and try again.</p>
      <button type="button" className="min-h-[44px] rounded-xl bg-[#111827] text-white px-4" onClick={() => window.location.reload()}>Reload app</button>
    </main>
  );
}

function registerOfflineShell() {
  // Offline shell + installability. Production only, so development never serves stale files.
  if ('serviceWorker' in navigator && import.meta.env.PROD) {
    const register = () => {
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
        /* not available (private mode, http): the app works without it */
      });
    };
    // Runtime config/branding can finish after the window load event.
    if (document.readyState === 'complete') register();
    else window.addEventListener('load', register, { once: true });
  }
}

/**
 * The tenant configuration is resolved before any application module is
 * imported, so one build carries no organisation identity and a wrong
 * configuration can never reach the Supabase client.
 */
async function boot() {
  let tenant: RuntimeTenant;
  try {
    tenant = await loadTenantConfig();
  } catch {
    renderUnavailable();
    return;
  }
  setActiveTenant(tenant);
  setMonitorContext({ build: tenant.mode === 'cloud' ? 'cloud' : 'demo' });
  // No error data leaves the device unless the owner approves an https receiver.
  const errorEndpoint = import.meta.env.VITE_ERROR_ENDPOINT ?? '';
  if (errorEndpoint) enableEndpointSink(errorEndpoint);
  if (tenant.mode === 'cloud' && tenant.name) {
    document.title = tenant.name;
    document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', tenant.name);
  }
  if (tenant.mode === 'cloud') {
    // The organisation identity is verified against the stored tenant id before
    // the workspace mounts, and a mismatch fails closed.
    try {
      const { loadOrganizationBrand } = await import('./cloud/organizationBrand');
      await loadOrganizationBrand();
    } catch {
      renderUnavailable();
      return;
    }
  }
  let loaded: [typeof import('./App.tsx'), typeof import('./cloud/Session')];
  try {
    loaded = await Promise.all([import('./App.tsx'), import('./cloud/Session')]);
  } catch {
    renderFatal();
    return;
  }
  const [{ default: App }, { SessionProvider }] = loaded;
  root.render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
  registerOfflineShell();
}

void boot();
