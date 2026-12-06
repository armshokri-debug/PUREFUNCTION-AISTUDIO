import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { loadOrganizationBrand } from './cloud/organizationBrand';
import './index.css';
import { SessionProvider } from './cloud/Session';
import {
  enableEndpointSink,
  installGlobalErrorMonitoring,
  setMonitorContext
} from './lib/monitoring';

// Failure monitoring starts before the first render, so a first-screen crash is
// recorded too. Everything here is best effort: it never throws and never waits.
installGlobalErrorMonitoring();
setMonitorContext({
  build: import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY ? 'cloud' : 'demo'
});
// No error data leaves the device unless the owner approves an https receiver.
const errorEndpoint = import.meta.env.VITE_ERROR_ENDPOINT ?? '';
if (errorEndpoint) enableEndpointSink(errorEndpoint);

const root = createRoot(document.getElementById('root')!);
function renderApp() {
  root.render(
    <SessionProvider>
      <App />
    </SessionProvider>
  );
}

if (import.meta.env.VITE_PF_TENANT_ID) {
  void loadOrganizationBrand().then(renderApp).catch(() => {
    root.render(
      <main className="p-6" role="alert">
        <p>This workspace is unavailable.</p>
        <button type="button" className="min-h-11 underline" onClick={() => location.reload()}>Retry</button>
      </main>
    );
  });
} else {
  renderApp();
}

// Offline shell + installability. Production only, so development never serves stale files.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* not available (private mode, http): the app works without it */
    });
  });
}
