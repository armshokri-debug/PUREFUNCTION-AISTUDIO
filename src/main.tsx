import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { SessionProvider } from './cloud/Session';
import {
  enableEndpointSink,
  installGlobalErrorMonitoring,
  setMonitorContext
} from './lib/monitoring';
import {initNativeShell, isNativeApp} from './lib/native';
import {initKeyboardViewport} from './lib/keyboardViewport';

// Failure monitoring starts before the first render, so a first-screen crash is
// recorded too. Everything here is best effort: it never throws and never waits.
installGlobalErrorMonitoring();
setMonitorContext({
  build: import.meta.env.VITE_SUPABASE_URL && import.meta.env.VITE_SUPABASE_ANON_KEY ? 'cloud' : 'demo'
});
// No error data leaves the device unless the owner approves an https receiver.
const errorEndpoint = import.meta.env.VITE_ERROR_ENDPOINT ?? '';
if (errorEndpoint) enableEndpointSink(errorEndpoint);

createRoot(document.getElementById('root')!).render(
  <SessionProvider>
    <App />
  </SessionProvider>
);

initKeyboardViewport();

// Native iOS/Android shell (Capacitor). No-op on the web/PWA.
void initNativeShell();

// Offline shell + installability. Production web only — the native app ships
// its bundle locally and must not register a service worker.
if (!isNativeApp() && 'serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* not available (private mode, http): the app works without it */
    });
  });
}
